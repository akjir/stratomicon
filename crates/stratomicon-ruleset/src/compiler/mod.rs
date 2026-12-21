// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Deterministic `STRAT-RULESET 0.5.0` compiler (`compile`) and isolated single-file authoring
//! checker (`check_ruleset`) enforcing `STRAT-RULESET-010`, `STRAT-RULESET-011`, and `STRAT-RULESET-012`.

mod conflicts;
mod pipeline;
mod rooting;

pub use crate::compiler::pipeline::{check_ruleset, compile, RulesetInput};
