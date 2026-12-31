// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Internal domain services delegated to by the public [`crate::CoreApi`] facade:
//! [`DocumentService`], [`LogService`], [`PluginService`], [`QueryService`],
//! [`VaultSession`], and [`WorkspaceService`].

pub(crate) mod change_group;
pub(crate) mod document;
pub(crate) mod logging;
pub(crate) mod plugin;
mod plugin_helpers;
pub(crate) mod plugin_secrets;
pub(crate) mod plugin_wasm;
pub(crate) mod query;
pub(crate) mod read_service;
pub(crate) mod telemetry;
pub(crate) mod vault_session;
pub(crate) mod workspace;

pub use self::document::{ConditionalFileRead, ResolvedVaultFileHandle};
pub use self::plugin::MAX_DEV_PLUGIN_DIRS;
pub use self::plugin_secrets::{
    build_plugin_secret_account_key, validate_plugin_secret_key, PluginSecretDeleteOutcome,
    PluginSecretGetOutcome, PluginSecretHasOutcome, PluginSecretScope, PluginSecretSetOutcome,
    PreparedPluginSecretDelete, PreparedPluginSecretGet, PreparedPluginSecretHas,
    PreparedPluginSecretSet, MAX_CACHED_PLUGIN_SECRETS, MAX_PLUGIN_SECRET_KEY_BYTES,
    MAX_PLUGIN_SECRET_VALUE_BYTES, MAX_SESSION_SECRETS_PER_PLUGIN, MAX_TOTAL_SESSION_SECRETS,
    PLUGIN_SECRET_NAMESPACE,
};
pub use self::plugin_wasm::PreparedCorePluginCommand;
pub use self::read_service::{CoreReadHandle, CoreReadSession};
pub use self::vault_session::MemoryTrimReport;

pub(crate) use self::change_group::{ChangeGroupService, RecordedChangeGroupStep};
pub(crate) use self::document::DocumentService;
pub(crate) use self::logging::{LogEventContext, LogService};
pub(crate) use self::plugin::PluginService;
pub(crate) use self::plugin_secrets::PluginSecretService;
pub(crate) use self::plugin_wasm::PluginCommandCacheContext;
pub(crate) use self::query::QueryService;
pub(crate) use self::telemetry::EventLogSink;
pub(crate) use self::vault_session::{VaultLifecycleDeps, VaultSession};
pub(crate) use self::workspace::{WorkspaceAccessContext, WorkspaceService};
