// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Runtime plugin discovery (equal unpacked directories and `.nomp` ZIP archives),
//! `SemVer` 2.0.0 version precedence, deterministic file-handler routing, bounded asset reading,
//! and sandboxed command/hook invocation.
//!
//! # Package Version and Format Precedence
//!
//! When multiple packages inside the same plugin directory declare the same `plugin_id`:
//! 1. Highest `SemVer` 2.0.0 `version` wins regardless of whether it is a directory or `.nomp` archive.
//! 2. On equal `SemVer`, an unpacked directory takes precedence over a `.nomp` archive.
//! 3. Ambiguous ties at the winning `(version, format)` pair return [`crate::error::PluginError::DuplicatePluginId`].
//!
//! # File Handler Precedence Rule
//!
//! When multiple registered plugins match a vault file (by lowercase extension or MIME type),
//! [`PluginRegistry::resolve_file_handler`] picks the winner deterministically by:
//! 1. Highest numeric `priority` declared in `file_handler`.
//! 2. `PluginOrigin::Core` over `PluginOrigin::External` on equal priority (prevents silent
//!    hijacking of core handlers by untrusted external plugins).
//! 3. Lexicographically smallest `plugin_id` as the final deterministic tie-breaker.

mod assets;
mod discovery;
mod dispatch;
mod store;
pub(crate) mod types;

pub use self::discovery::EXCLUDE_REQUIRED_CORE_PLUGINS;
pub use self::store::PluginRegistry;
pub use self::types::{
    ActiveCoreVaultSeed, ActivePluginRuleset, ExternalPluginLoadReport,
    IgnoredOlderPluginCandidate, PluginDescriptor, PreparedCorePluginsReload,
    PreparedWasmInvocation, ResolvedPluginAsset, SkippedPluginCandidate, StagedExternalPlugins,
    MAX_REGISTERED_PLUGINS,
};
