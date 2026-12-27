// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Compile-time Core plugin SHA-256 whitelist and embedded runtime bundle materialization.

mod bundle;
mod whitelist;

pub(crate) use bundle::{
    bundle_contains_all_core_plugin_manifests, materialize_embedded_core_plugins,
};
pub(crate) use whitelist::build_core_plugin_whitelist;
#[cfg(test)]
pub(crate) use whitelist::CORE_PLUGIN_IDS;
