// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade delegating pure `STRAT-RULESET 0.5.0` authoring checks, compilation,
//! read-only validation, and Schema Introspection to [`PluginService`].

use stratomicon_library::nom_base::NomBaseError;
use stratomicon_ruleset::{CompileError, CompiledRegistry, RulesetOrigin, ValidationReport};

use crate::api::CoreApi;
use crate::services::PluginService;

impl CoreApi {
    /// Performs an isolated authoring check on a raw `NOM 1.0.0` `ruleset` string without activating it
    /// (`STRAT-RULESET-003`, `STRAT-RULESET-011`).
    ///
    /// # Errors
    ///
    /// Returns [`NomBaseError`] when Layer 1 `NOM Base 1.0.0` decoding fails.
    pub fn check_ruleset_nom(
        raw_nom: &str,
        expected: Option<(RulesetOrigin, &str)>,
    ) -> Result<Result<(), Vec<CompileError>>, NomBaseError> {
        PluginService::check_ruleset_nom(raw_nom, expected)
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
        PluginService::compile_ruleset_registry(inputs)
    }

    /// Returns read-only Schema Introspector access to the currently active [`CompiledRegistry`]
    /// (`STRAT-RULESET-002`, `STRAT-RULESET-016`).
    #[must_use]
    pub fn ruleset_registry(&self) -> &CompiledRegistry {
        self.plugins.ruleset_registry()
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
        self.plugins.validate_nom_against_active_rulesets(raw_nom)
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
        PluginService::validate_nom_with_registry(raw_nom, registry)
    }
}
