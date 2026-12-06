// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, I/O-free `STRAT-RULESET 0.5.0` Layer 2 schema compiler, authoring checker, validator,
//! and read-only Schema Introspector on top of `NOM Base 1.0.0`.

pub(crate) mod arg_parser;
pub(crate) mod compiler;
pub(crate) mod diagnostics;
pub(crate) mod meta_parser;
pub(crate) mod model;
pub(crate) mod primitives;
pub(crate) mod registry;
pub(crate) mod validator;

pub(crate) use crate::ruleset::compiler::{check_ruleset, compile, RulesetInput};
pub use crate::ruleset::diagnostics::{
    CompileError, CompileErrorCode, DiagnosticCode, DiagnosticSeverity, EntityValidationStatus,
    ValidationDiagnostic, ValidationReport,
};
pub use crate::ruleset::model::{
    ArgSlotKind, ArgSlotRule, BlockRefBound, BlocksMode, DefaultValue, FieldRule, FloatRange,
    IntRange, LengthRange, PrimitiveType, RulesetOrigin, TargetSelector, UnknownMemberPolicy,
    WildcardFieldRule, MAX_ACTIVE_RULESETS, MAX_DESCRIPTION_SCALARS, MAX_DIAGNOSTICS_PER_FILE,
    MAX_ENUM_VALUES, MAX_FIELDS_PER_RULE, MAX_IDENT_LENGTH_BYTES, MAX_NAMESPACE_BYTES,
    MAX_RULES_PER_RULESET, MAX_RULE_FILE_DEPTH, MAX_SEMVER_BYTES, MAX_STRING_LENGTH_SCALARS,
    MAX_SUB_BLOCK_REFS_PER_RULE, MAX_URL_BYTES, RULESET_SPEC_VERSION,
};
pub use crate::ruleset::registry::{
    BlockRule, CompiledRegistry, CompiledRulesetMeta, EntityRule, SubBlockRule,
};
pub(crate) use crate::ruleset::validator::validate;
