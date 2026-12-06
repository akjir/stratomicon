// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure `STRAT-RULESET 0.5.0` authoring checks, compilation, read-only validation, and Schema
//! Introspection methods on [`CoreApi`].

use stratomicon_library::nom_base::{parse_nom_base_str, FileNode, NomBaseError};
use stratomicon_ruleset::{
    check_ruleset, compile, validate, CompileError, CompileErrorCode, CompiledRegistry,
    RulesetInput, RulesetOrigin, ValidationReport, MAX_ACTIVE_RULESETS,
};

use crate::api::CoreApi;

impl CoreApi {
    /// Performs an isolated authoring check on a raw `NOM 1.0.0` `ruleset` string without activating it
    /// (`STRAT-RULESET-003`, `STRAT-RULESET-011`).
    ///
    /// # Errors
    ///
    /// Returns [`NomBaseError`] when Layer 1 `NOM Base 1.0.0` decoding fails.
    pub fn check_ruleset_nom(
        &self,
        raw_nom: &str,
        expected: Option<(RulesetOrigin, &str)>,
    ) -> Result<Result<(), Vec<CompileError>>, NomBaseError> {
        let _ = &self.rulesets;
        let parsed = parse_nom_base_str(raw_nom)?;
        Ok(check_ruleset(&parsed, expected))
    }

    /// Compiles explicit `(origin, verified_namespace, raw_nom)` ruleset inputs into an immutable
    /// [`CompiledRegistry`] without mutating this [`CoreApi`]'s active registry (`STRAT-RULESET-011`).
    ///
    /// # Errors
    ///
    /// Returns [`NomBaseError`] when any input fails Layer 1 `NOM Base 1.0.0` decoding.
    pub fn compile_ruleset_registry(
        inputs: &[(RulesetOrigin, &str, &str)],
    ) -> Result<Result<CompiledRegistry, CompileError>, NomBaseError> {
        if inputs.len() > MAX_ACTIVE_RULESETS {
            return Ok(Err(CompileError::at_origin(
                CompileErrorCode::LimitExceeded,
                None,
                None,
                "Active ruleset count exceeds MAX_ACTIVE_RULESETS (256).",
            )));
        }
        let mut parsed_nodes: Vec<FileNode> = Vec::with_capacity(inputs.len());
        for (_, _, raw_nom) in inputs {
            parsed_nodes.push(parse_nom_base_str(raw_nom)?);
        }
        let mut compiler_inputs: Vec<RulesetInput<'_>> = Vec::with_capacity(inputs.len());
        for ((origin, verified_namespace, _), file_node) in inputs.iter().zip(parsed_nodes.iter()) {
            compiler_inputs.push(RulesetInput {
                file_node,
                origin: *origin,
                verified_namespace,
            });
        }
        Ok(compile(&compiler_inputs))
    }

    /// Returns read-only Schema Introspector access to the currently active [`CompiledRegistry`]
    /// (`STRAT-RULESET-002`, `STRAT-RULESET-016`).
    #[must_use]
    pub const fn ruleset_registry(&self) -> &CompiledRegistry {
        &self.rulesets
    }

    /// Validates a raw `NOM 1.0.0` string read-only against this [`CoreApi`]'s active rulesets
    /// (`STRAT-RULESET-013`).
    ///
    /// # Errors
    ///
    /// Returns [`NomBaseError`] when Layer 1 `NOM Base 1.0.0` decoding fails.
    pub fn validate_nom_against_active_rulesets(
        &self,
        raw_nom: &str,
    ) -> Result<ValidationReport, NomBaseError> {
        Self::validate_nom_with_registry(raw_nom, &self.rulesets)
    }

    /// Validates a raw `NOM 1.0.0` string read-only against an explicit [`CompiledRegistry`]
    /// (`STRAT-RULESET-013`).
    ///
    /// # Errors
    ///
    /// Returns [`NomBaseError`] when Layer 1 `NOM Base 1.0.0` decoding fails.
    pub fn validate_nom_with_registry(
        raw_nom: &str,
        registry: &CompiledRegistry,
    ) -> Result<ValidationReport, NomBaseError> {
        let parsed = parse_nom_base_str(raw_nom)?;
        Ok(validate(&parsed, registry))
    }
}
