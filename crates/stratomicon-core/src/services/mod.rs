// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Internal domain services delegated to by the public [`crate::CoreApi`] facade:
//! [`ConfigService`], [`DocumentService`], [`LogService`], [`PluginService`], [`QueryService`],
//! [`VaultSession`], and [`WorkspaceService`].

pub(crate) mod change_group;
pub(crate) mod config;
pub(crate) mod document;
pub(crate) mod logging;
pub(crate) mod plugin;
mod plugin_helpers;
pub(crate) mod plugin_wasm;
pub(crate) mod query;
pub(crate) mod read_service;
pub(crate) mod telemetry;
pub(crate) mod vault_session;
pub(crate) mod workspace;

pub use self::document::{ConditionalFileRead, ResolvedVaultFileHandle};
pub use self::plugin::MAX_DEV_PLUGIN_DIRS;
pub use self::plugin_wasm::PreparedCorePluginCommand;
pub use self::read_service::{CoreReadHandle, CoreReadSession};
pub use self::vault_session::MemoryTrimReport;

pub(crate) use self::change_group::{ChangeGroupService, RecordedChangeGroupStep};
pub(crate) use self::config::ConfigService;
pub(crate) use self::document::DocumentService;
pub(crate) use self::logging::{LogEventContext, LogService};
pub(crate) use self::plugin::PluginService;
pub(crate) use self::query::QueryService;
pub(crate) use self::telemetry::EventLogSink;
pub(crate) use self::vault_session::{VaultLifecycleDeps, VaultSession};
pub(crate) use self::workspace::{WorkspaceAccessContext, WorkspaceService};
