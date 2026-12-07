// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, I/O-free `STRAT-RULESET 0.5.0` Layer 2 schema compiler, authoring checker, validator,
//! and read-only Schema Introspector on top of `NOM Base 1.0.0`.

#![forbid(unsafe_code)]

mod arg_parser;
mod compiler;
mod diagnostics;
mod meta_parser;
mod model;
mod primitives;
mod registry;
mod validator;

pub use crate::compiler::{check_ruleset, compile, RulesetInput};
pub use crate::diagnostics::{
    CompileError, CompileErrorCode, DiagnosticCode, DiagnosticSeverity, EntityValidationStatus,
    ValidationDiagnostic, ValidationReport,
};
pub use crate::model::{
    ArgSlotKind, ArgSlotRule, BlockRefBound, BlocksMode, DefaultValue, FieldRule, FloatRange,
    IntRange, LengthRange, ParsePrimitiveTypeError, PrimitiveType, RulesetOrigin, TargetSelector,
    UnknownMemberPolicy, WildcardFieldRule, MAX_ACTIVE_RULESETS, MAX_DESCRIPTION_SCALARS,
    MAX_DIAGNOSTICS_PER_FILE, MAX_ENUM_VALUES, MAX_FIELDS_PER_RULE, MAX_IDENT_LENGTH_BYTES,
    MAX_NAMESPACE_BYTES, MAX_RULES_PER_RULESET, MAX_RULE_FILE_DEPTH, MAX_SEMVER_BYTES,
    MAX_STRING_LENGTH_SCALARS, MAX_SUB_BLOCK_REFS_PER_RULE, MAX_URL_BYTES, RULESET_SPEC_VERSION,
};
pub use crate::registry::{
    BlockRule, CompiledRegistry, CompiledRulesetMeta, EntityRule, SubBlockRule,
};
pub use crate::validator::validate;
