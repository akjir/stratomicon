// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared read-only wire DTOs for `STRAT-RULESET 0.5.0` Schema Introspection (`ActiveSchemaDto`),
//! Layer 2 validation reports (`ValidationReportDto`), and ruleset authoring compile errors.

use serde::Serialize;
use stratomicon_core::{
    ArgSlotKind, ArgSlotRule, BlockRefBound, BlockRule, BlocksMode, CompileError, CompiledRegistry,
    CompiledRulesetMeta, DefaultValue, DiagnosticSeverity, EntityRule, EntityValidationStatus,
    FieldRule, FloatRange, IntRange, LengthRange, RulesetOrigin, SubBlockRule, TargetSelector,
    UnknownMemberPolicy, ValidationDiagnostic, ValidationReport, WildcardFieldRule,
};

/// Complete read-only wire projection of the active [`CompiledRegistry`] for UI, plugins, and MCP.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveSchemaDto {
    /// Compiled Top-Level Block rules across all active plugin rulesets.
    pub block_rules: Vec<BlockRuleDto>,
    /// Compiled root Entity rules across all active plugin rulesets.
    pub entity_rules: Vec<EntityRuleDto>,
    /// Metadata for every active compiled plugin ruleset.
    pub rulesets: Vec<RulesetMetaDto>,
    /// Compiled Nested Sub-Block rules across all active plugin rulesets.
    pub sub_block_rules: Vec<SubBlockRuleDto>,
}

impl From<&CompiledRegistry> for ActiveSchemaDto {
    fn from(registry: &CompiledRegistry) -> Self {
        Self {
            block_rules: registry
                .all_block_rules()
                .iter()
                .map(BlockRuleDto::from)
                .collect(),
            entity_rules: registry
                .entity_rules()
                .iter()
                .map(EntityRuleDto::from)
                .collect(),
            rulesets: registry
                .rulesets()
                .iter()
                .map(RulesetMetaDto::from)
                .collect(),
            sub_block_rules: registry
                .all_sub_block_rules()
                .iter()
                .map(SubBlockRuleDto::from)
                .collect(),
        }
    }
}

/// Read-only wire DTO describing one positional or variadic `arg` slot inside a field rule.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArgSlotRuleDto {
    /// Optional validated typed default literal for Schema Introspection.
    pub default_value: Option<DefaultValueDto>,
    /// Optional plain-text slot description.
    pub description: Option<String>,
    /// Allowed bare-word values when `primitive_type == "enum"`.
    pub enum_values: Vec<String>,
    /// Optional inclusive `f64` bounds when `primitive_type == "float"`.
    pub float_range: Option<FloatRangeDto>,
    /// Optional inclusive `i64` bounds when `primitive_type == "int"`.
    pub int_range: Option<IntRangeDto>,
    /// Slot kind (`"fixed"` or `"rest"`).
    pub kind: &'static str,
    /// Optional inclusive length bounds (`string` scalars; `ident`/`url` UTF-8 bytes).
    pub length_range: Option<LengthRangeDto>,
    /// Maximum trailing arguments when `kind == "rest"`.
    pub max_args: Option<usize>,
    /// Minimum trailing arguments when `kind == "rest"`.
    pub min_args: Option<usize>,
    /// True when this fixed positional slot may be omitted.
    pub optional: bool,
    /// One-based fixed slot index (`1..=64`) when `kind == "fixed"`.
    pub position: Option<u8>,
    /// Exact lowercase `STRAT-RULESET 0.5.0` primitive type token.
    pub primitive_type: &'static str,
}

impl From<&ArgSlotRule> for ArgSlotRuleDto {
    fn from(slot: &ArgSlotRule) -> Self {
        let (kind, position, min_args, max_args) = match slot.kind() {
            ArgSlotKind::Fixed(index) => ("fixed", Some(index), None, None),
            ArgSlotKind::Rest { max_args, min_args } => {
                ("rest", None, Some(min_args), Some(max_args))
            }
        };
        Self {
            default_value: slot.default_value().map(DefaultValueDto::from),
            description: slot.description().map(str::to_owned),
            enum_values: slot.enum_values().to_vec(),
            float_range: slot.float_range().map(FloatRangeDto::from),
            int_range: slot.int_range().map(IntRangeDto::from),
            kind,
            length_range: slot.length_range().map(LengthRangeDto::from),
            max_args,
            min_args,
            optional: slot.optional(),
            position,
            primitive_type: slot.primitive_type().as_str(),
        }
    }
}

/// Wire DTO describing an explicit `allow_block` or `sub_block` directive cardinality bound.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockRefBoundDto {
    /// Target child block directive name.
    pub directive: String,
    /// Inclusive maximum occurrences.
    pub max: usize,
    /// Inclusive minimum occurrences.
    pub min: usize,
}

impl From<&BlockRefBound> for BlockRefBoundDto {
    fn from(bound: &BlockRefBound) -> Self {
        Self {
            directive: bound.directive.clone(),
            max: bound.max,
            min: bound.min,
        }
    }
}

/// Wire DTO describing one compiled Top-Level `block_rule`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockRuleDto {
    /// Optional wildcard `any_field` rule.
    pub any_field: Option<WildcardFieldRuleDto>,
    /// Entity directive target selector (`*` or explicit directives).
    pub applies_to: TargetSelectorDto,
    /// Optional plain-text block description.
    pub description: Option<String>,
    /// Target Top-Level Block directive name.
    pub directive: String,
    /// Named direct field rules in rule declaration order.
    pub fields: Vec<FieldRuleDto>,
    /// Optional tightened maximum direct statements bound.
    pub max_stmts: Option<usize>,
    /// Owning ruleset namespace (`"core"` or `<plugin_id>`).
    pub namespace: String,
    /// Verified trust origin (`"core"` or `"external"`).
    pub origin: &'static str,
    /// Stable `NOM Base` `<block_id>` of this `block_rule`.
    pub rule_id: String,
    /// Originating `ruleset` `<entity_id>`.
    pub ruleset_id: String,
    /// Explicit child `sub_block` cardinality bounds in declaration order.
    pub sub_block_refs: Vec<BlockRefBoundDto>,
    /// Nested Sub-Block openness policy (`"open"` or `"closed"`).
    pub sub_blocks_mode: &'static str,
    /// Unknown direct field policy (`"preserve"`, `"warn"`, or `"reject"`).
    pub unknown_fields: &'static str,
    /// Unknown Nested Sub-Block policy (`"preserve"`, `"warn"`, or `"reject"`).
    pub unknown_sub_blocks: &'static str,
}

impl From<&BlockRule> for BlockRuleDto {
    fn from(rule: &BlockRule) -> Self {
        Self {
            any_field: rule.any_field().map(WildcardFieldRuleDto::from),
            applies_to: TargetSelectorDto::from(rule.applies_to()),
            description: rule.description().map(str::to_owned),
            directive: rule.directive().to_owned(),
            fields: rule.fields().iter().map(FieldRuleDto::from).collect(),
            max_stmts: rule.max_stmts(),
            namespace: rule.namespace().to_owned(),
            origin: ruleset_origin_str(rule.origin()),
            rule_id: rule.rule_id().to_owned(),
            ruleset_id: rule.ruleset_id().to_owned(),
            sub_block_refs: rule
                .sub_block_refs()
                .iter()
                .map(BlockRefBoundDto::from)
                .collect(),
            sub_blocks_mode: blocks_mode_str(rule.sub_blocks_mode()),
            unknown_fields: unknown_policy_str(rule.unknown_fields()),
            unknown_sub_blocks: unknown_policy_str(rule.unknown_sub_blocks()),
        }
    }
}

/// Wire DTO describing one `STRAT-RULESET 0.5.0` authoring or compilation error.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileErrorDto {
    /// Exact Appendix A.1 (`STRAT-RULESET-ERR-001`) error code name.
    pub code: &'static str,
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

impl From<CompileError> for CompileErrorDto {
    fn from(error: CompileError) -> Self {
        Self {
            code: error.code.as_str(),
            column: error.column,
            line: error.line,
            message: error.message,
            rule_block_id: error.rule_block_id,
            ruleset_entity_id: error.ruleset_entity_id,
        }
    }
}

/// Tagged wire DTO for a validated typed default literal (`STRAT-RULESET-009`).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "type", content = "value")]
pub enum DefaultValueDto {
    /// Boolean default literal.
    Bool(bool),
    /// Proleptic Gregorian `YYYY-MM-DD` date literal.
    Date(String),
    /// Closed `enum` bare-word literal.
    Enum(String),
    /// Finite IEEE-754 `f64` literal.
    Float(f64),
    /// Valid `<directive_name>` identifier literal.
    Ident(String),
    /// Signed 64-bit integer literal.
    Int(i64),
    /// Strict `SemVer` 2.0.0 literal.
    Semver(String),
    /// Decoded UTF-8 string literal.
    String(String),
    /// Safe `http://` or `https://` URL literal.
    Url(String),
    /// Strict `NOM-TYPE-001` UTC timestamp literal (`YYYY-MM-DDTHH:MM:SSZ`).
    UtcTimestamp(String),
}

impl From<&DefaultValue> for DefaultValueDto {
    fn from(value: &DefaultValue) -> Self {
        match value {
            DefaultValue::Bool(flag) => Self::Bool(*flag),
            DefaultValue::Date(date) => Self::Date(date.clone()),
            DefaultValue::Enum(member) => Self::Enum(member.clone()),
            DefaultValue::Float(number) => Self::Float(*number),
            DefaultValue::Ident(identifier) => Self::Ident(identifier.clone()),
            DefaultValue::Int(number) => Self::Int(*number),
            DefaultValue::Semver(version) => Self::Semver(version.clone()),
            DefaultValue::String(text) => Self::String(text.clone()),
            DefaultValue::Url(url) => Self::Url(url.clone()),
            DefaultValue::UtcTimestamp(timestamp) => Self::UtcTimestamp(timestamp.to_string()),
        }
    }
}

/// Wire DTO describing one compiled root `entity_rule`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityRuleDto {
    /// Explicit Top-Level `allow_block` cardinality bounds in declaration order.
    pub allow_blocks: Vec<BlockRefBoundDto>,
    /// Optional wildcard `any_field` rule.
    pub any_field: Option<WildcardFieldRuleDto>,
    /// Top-Level Block openness policy (`"open"` or `"closed"`).
    pub blocks_mode: &'static str,
    /// Optional plain-text entity description.
    pub description: Option<String>,
    /// Target root `<entity_directive>` name.
    pub directive: String,
    /// Named direct Entity field rules in declaration order.
    pub fields: Vec<FieldRuleDto>,
    /// Optional tightened maximum live blocks bound.
    pub max_blocks: Option<usize>,
    /// Optional tightened maximum direct statements bound.
    pub max_stmts: Option<usize>,
    /// Owning ruleset namespace (`"core"` or `<plugin_id>`).
    pub namespace: String,
    /// Verified trust origin (`"core"` or `"external"`).
    pub origin: &'static str,
    /// Stable `NOM Base` `<block_id>` of this `entity_rule`.
    pub rule_id: String,
    /// Originating `ruleset` `<entity_id>`.
    pub ruleset_id: String,
    /// Unknown Top-Level Block policy (`"preserve"`, `"warn"`, or `"reject"`).
    pub unknown_blocks: &'static str,
    /// Unknown direct Entity field policy (`"preserve"`, `"warn"`, or `"reject"`).
    pub unknown_fields: &'static str,
}

impl From<&EntityRule> for EntityRuleDto {
    fn from(rule: &EntityRule) -> Self {
        Self {
            allow_blocks: rule
                .allow_blocks()
                .iter()
                .map(BlockRefBoundDto::from)
                .collect(),
            any_field: rule.any_field().map(WildcardFieldRuleDto::from),
            blocks_mode: blocks_mode_str(rule.blocks_mode()),
            description: rule.description().map(str::to_owned),
            directive: rule.directive().to_owned(),
            fields: rule.fields().iter().map(FieldRuleDto::from).collect(),
            max_blocks: rule.max_blocks(),
            max_stmts: rule.max_stmts(),
            namespace: rule.namespace().to_owned(),
            origin: ruleset_origin_str(rule.origin()),
            rule_id: rule.rule_id().to_owned(),
            ruleset_id: rule.ruleset_id().to_owned(),
            unknown_blocks: unknown_policy_str(rule.unknown_blocks()),
            unknown_fields: unknown_policy_str(rule.unknown_fields()),
        }
    }
}

/// Tagged wire DTO for the top-level entity status of a [`ValidationReportDto`].
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum EntityValidationStatusDto {
    /// Target entity matched an active `entity_rule`.
    #[serde(rename_all = "camelCase")]
    Matched {
        /// Originating `entity_rule` `<block_id>`.
        rule_id: String,
        /// Originating active `ruleset` `<entity_id>`.
        ruleset_id: String,
    },
    /// Root entity directive is `ruleset`; authoring diagnostics are reported in `rulesetErrors`.
    MetaRuleset,
    /// No active `entity_rule` matched (`NOM-EXT-001` graceful degradation).
    UnrecognizedEntity,
}

impl From<EntityValidationStatus> for EntityValidationStatusDto {
    fn from(status: EntityValidationStatus) -> Self {
        match status {
            EntityValidationStatus::Matched {
                rule_id,
                ruleset_id,
            } => Self::Matched {
                rule_id,
                ruleset_id,
            },
            EntityValidationStatus::MetaRuleset => Self::MetaRuleset,
            EntityValidationStatus::UnrecognizedEntity => Self::UnrecognizedEntity,
        }
    }
}

/// Wire DTO describing one named `field` rule inside an entity, block, or sub-block rule.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldRuleDto {
    /// Optional plain-text field description.
    pub description: Option<String>,
    /// Contiguous fixed positional argument slots (`1..=k`).
    pub fixed_args: Vec<ArgSlotRuleDto>,
    /// Inclusive maximum occurrences inside one parent node.
    pub max_occurrences: usize,
    /// Inclusive minimum occurrences inside one parent node.
    pub min_occurrences: usize,
    /// Matched `<field_name>`.
    pub name: String,
    /// Optional variadic `arg rest` slot descriptor.
    pub rest_arg: Option<ArgSlotRuleDto>,
}

impl From<&FieldRule> for FieldRuleDto {
    fn from(rule: &FieldRule) -> Self {
        Self {
            description: rule.description().map(str::to_owned),
            fixed_args: rule.fixed_args().iter().map(ArgSlotRuleDto::from).collect(),
            max_occurrences: rule.max_occurrences(),
            min_occurrences: rule.min_occurrences(),
            name: rule.name().to_owned(),
            rest_arg: rule.rest_arg().map(ArgSlotRuleDto::from),
        }
    }
}

/// Wire DTO for an inclusive finite `f64` numeric range constraint.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FloatRangeDto {
    /// Inclusive upper bound.
    pub max: f64,
    /// Inclusive lower bound.
    pub min: f64,
}

impl From<FloatRange> for FloatRangeDto {
    fn from(range: FloatRange) -> Self {
        Self {
            max: range.max,
            min: range.min,
        }
    }
}

/// Wire DTO for an inclusive signed 64-bit integer range constraint.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntRangeDto {
    /// Inclusive upper bound.
    pub max: i64,
    /// Inclusive lower bound.
    pub min: i64,
}

impl From<IntRange> for IntRangeDto {
    fn from(range: IntRange) -> Self {
        Self {
            max: range.max,
            min: range.min,
        }
    }
}

/// Wire DTO for an inclusive length constraint (`string` scalars; `ident`/`url` UTF-8 bytes).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LengthRangeDto {
    /// Inclusive maximum length.
    pub max: usize,
    /// Inclusive minimum length.
    pub min: usize,
}

impl From<LengthRange> for LengthRangeDto {
    fn from(range: LengthRange) -> Self {
        Self {
            max: range.max,
            min: range.min,
        }
    }
}

/// Wire DTO describing metadata for one compiled active `ruleset` file.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RulesetMetaDto {
    /// Optional plain-text ruleset summary.
    pub description: Option<String>,
    /// Ruleset root Entity `<entity_id>`.
    pub entity_id: String,
    /// Verified ruleset namespace (`"core"` or `<plugin_id>`).
    pub namespace: String,
    /// Verified trust origin (`"core"` or `"external"`).
    pub origin: &'static str,
    /// Exact `ruleset_spec` version token (`"0.5.0"`).
    pub ruleset_spec: String,
    /// Strict `SemVer` 2.0.0 ruleset version.
    pub version: String,
}

impl From<&CompiledRulesetMeta> for RulesetMetaDto {
    fn from(metadata: &CompiledRulesetMeta) -> Self {
        Self {
            description: metadata.description.clone(),
            entity_id: metadata.entity_id.clone(),
            namespace: metadata.namespace.clone(),
            origin: ruleset_origin_str(metadata.origin),
            ruleset_spec: metadata.ruleset_spec.clone(),
            version: metadata.version.clone(),
        }
    }
}

/// Wire DTO describing one compiled `sub_block_rule`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubBlockRuleDto {
    /// Optional wildcard `any_field` rule.
    pub any_field: Option<WildcardFieldRuleDto>,
    /// Optional plain-text sub-block description.
    pub description: Option<String>,
    /// Target Nested Sub-Block directive name.
    pub directive: String,
    /// Named direct field rules in declaration order.
    pub fields: Vec<FieldRuleDto>,
    /// True when this unprefixed External rule binds strictly to parents of the same namespace.
    pub is_plugin_private: bool,
    /// Optional tightened maximum direct statements bound.
    pub max_stmts: Option<usize>,
    /// Owning ruleset namespace (`"core"` or `<plugin_id>`).
    pub namespace: String,
    /// Verified trust origin (`"core"` or `"external"`).
    pub origin: &'static str,
    /// Enclosing parent directive target selector (`*` or explicit directives).
    pub parents: TargetSelectorDto,
    /// Stable `NOM Base` `<block_id>` of this `sub_block_rule`.
    pub rule_id: String,
    /// Originating `ruleset` `<entity_id>`.
    pub ruleset_id: String,
    /// Explicit nested child `sub_block` cardinality bounds in declaration order.
    pub sub_block_refs: Vec<BlockRefBoundDto>,
    /// Nested child Sub-Block openness policy (`"open"` or `"closed"`).
    pub sub_blocks_mode: &'static str,
    /// Unknown direct field policy (`"preserve"`, `"warn"`, or `"reject"`).
    pub unknown_fields: &'static str,
    /// Unknown nested child Sub-Block policy (`"preserve"`, `"warn"`, or `"reject"`).
    pub unknown_sub_blocks: &'static str,
}

impl From<&SubBlockRule> for SubBlockRuleDto {
    fn from(rule: &SubBlockRule) -> Self {
        Self {
            any_field: rule.any_field().map(WildcardFieldRuleDto::from),
            description: rule.description().map(str::to_owned),
            directive: rule.directive().to_owned(),
            fields: rule.fields().iter().map(FieldRuleDto::from).collect(),
            is_plugin_private: rule.is_plugin_private(),
            max_stmts: rule.max_stmts(),
            namespace: rule.namespace().to_owned(),
            origin: ruleset_origin_str(rule.origin()),
            parents: TargetSelectorDto::from(rule.parents()),
            rule_id: rule.rule_id().to_owned(),
            ruleset_id: rule.ruleset_id().to_owned(),
            sub_block_refs: rule
                .sub_block_refs()
                .iter()
                .map(BlockRefBoundDto::from)
                .collect(),
            sub_blocks_mode: blocks_mode_str(rule.sub_blocks_mode()),
            unknown_fields: unknown_policy_str(rule.unknown_fields()),
            unknown_sub_blocks: unknown_policy_str(rule.unknown_sub_blocks()),
        }
    }
}

/// Tagged wire DTO describing a `block_rule.applies_to` or `sub_block_rule.parent` selector.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum TargetSelectorDto {
    /// Explicit list of target directives.
    Explicit {
        /// Unique lowercase target directives.
        directives: Vec<String>,
    },
    /// Universal wildcard selector (`*`).
    Wildcard,
}

impl From<&TargetSelector> for TargetSelectorDto {
    fn from(selector: &TargetSelector) -> Self {
        match selector {
            TargetSelector::Explicit(directives) => Self::Explicit {
                directives: directives.clone(),
            },
            TargetSelector::Wildcard => Self::Wildcard,
        }
    }
}

/// Wire DTO describing one Layer 2 validation diagnostic (`STRAT-RULESET-015`).
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationDiagnosticDto {
    /// Canonical `NOM-ADDR-001` address `<entity_id>[:<block_id>]*`.
    pub address: String,
    /// One-based argument index when applicable.
    pub arg_index: Option<usize>,
    /// Exact Appendix A.2 (`STRAT-RULESET-ERR-002`) diagnostic code name.
    pub code: &'static str,
    /// One-based UTF-8 byte column (`1` for spanless in-memory models).
    pub column: usize,
    /// Target `<field_name>` when applicable.
    pub field_name: Option<String>,
    /// One-based physical line number (`1` for spanless in-memory models).
    pub line: usize,
    /// Concise factual English diagnostic message.
    pub message: String,
    /// Originating rule `<block_id>`.
    pub rule_id: String,
    /// Originating active `ruleset` `<entity_id>`.
    pub ruleset_id: String,
    /// Lowercase severity (`"error"` or `"warning"`).
    pub severity: &'static str,
}

impl From<ValidationDiagnostic> for ValidationDiagnosticDto {
    fn from(diagnostic: ValidationDiagnostic) -> Self {
        Self {
            address: diagnostic.address,
            arg_index: diagnostic.arg_index,
            code: diagnostic.code.as_str(),
            column: diagnostic.column,
            field_name: diagnostic.field_name,
            line: diagnostic.line,
            message: diagnostic.message,
            rule_id: diagnostic.rule_id,
            ruleset_id: diagnostic.ruleset_id,
            severity: severity_str(diagnostic.severity),
        }
    }
}

/// Wire DTO describing a complete read-only Layer 2 validation report (`STRAT-RULESET-015`).
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationReportDto {
    /// Ordered Layer 2 diagnostics (`0..=256`).
    pub diagnostics: Vec<ValidationDiagnosticDto>,
    /// Top-level Entity lookup outcome (`matched`, `meta_ruleset`, or `unrecognized_entity`).
    pub entity_status: EntityValidationStatusDto,
    /// True when any `error`-severity diagnostic exists or `truncated == true`.
    pub has_errors: bool,
    /// True when `entity_status` is `matched`, `has_errors == false`, and `truncated == false`.
    pub is_conformant: bool,
    /// True when additional diagnostics beyond the 256 cap were omitted.
    pub truncated: bool,
}

impl From<ValidationReport> for ValidationReportDto {
    fn from(report: ValidationReport) -> Self {
        let has_errors = report.has_errors();
        let is_conformant = report.is_conformant();
        Self {
            diagnostics: report
                .diagnostics
                .into_iter()
                .map(ValidationDiagnosticDto::from)
                .collect(),
            entity_status: EntityValidationStatusDto::from(report.entity_status),
            has_errors,
            is_conformant,
            truncated: report.truncated,
        }
    }
}

/// Wire DTO describing a wildcard `any_field` rule.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WildcardFieldRuleDto {
    /// Optional plain-text wildcard field description.
    pub description: Option<String>,
    /// Contiguous fixed positional argument slots (`1..=k`).
    pub fixed_args: Vec<ArgSlotRuleDto>,
    /// Inclusive maximum total wildcard-matched field statements.
    pub max_occurrences: usize,
    /// Inclusive minimum total wildcard-matched field statements.
    pub min_occurrences: usize,
    /// Optional variadic `arg rest` slot descriptor.
    pub rest_arg: Option<ArgSlotRuleDto>,
    /// True when duplicate wildcard-matched `<field_name>`s emit `DuplicateFieldKey`.
    pub unique_keys: bool,
}

impl From<&WildcardFieldRule> for WildcardFieldRuleDto {
    fn from(rule: &WildcardFieldRule) -> Self {
        Self {
            description: rule.description().map(str::to_owned),
            fixed_args: rule.fixed_args().iter().map(ArgSlotRuleDto::from).collect(),
            max_occurrences: rule.max_occurrences(),
            min_occurrences: rule.min_occurrences(),
            rest_arg: rule.rest_arg().map(ArgSlotRuleDto::from),
            unique_keys: rule.unique_keys(),
        }
    }
}

/// Converts [`BlocksMode`] into its canonical lowercase wire token.
const fn blocks_mode_str(mode: BlocksMode) -> &'static str {
    match mode {
        BlocksMode::Closed => "closed",
        BlocksMode::Open => "open",
    }
}

/// Converts [`RulesetOrigin`] into its canonical lowercase wire token.
const fn ruleset_origin_str(origin: RulesetOrigin) -> &'static str {
    match origin {
        RulesetOrigin::Core => "core",
        RulesetOrigin::External => "external",
    }
}

/// Converts [`DiagnosticSeverity`] into its canonical lowercase wire token.
const fn severity_str(severity: DiagnosticSeverity) -> &'static str {
    match severity {
        DiagnosticSeverity::Error => "error",
        DiagnosticSeverity::Warning => "warning",
    }
}

/// Converts [`UnknownMemberPolicy`] into its canonical lowercase wire token.
const fn unknown_policy_str(policy: UnknownMemberPolicy) -> &'static str {
    match policy {
        UnknownMemberPolicy::Preserve => "preserve",
        UnknownMemberPolicy::Reject => "reject",
        UnknownMemberPolicy::Warn => "warn",
    }
}
