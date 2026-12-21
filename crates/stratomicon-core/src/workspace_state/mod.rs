// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Disposable, device-local per-vault workspace and plugin session state storage.

mod store;
mod types;

pub use self::types::{
    WorkspaceStateBatchUpdate, WorkspaceStateEntry, WorkspaceStatePayload, WorkspaceStateSnapshot,
    MAX_CORE_PLUGIN_STATE_BYTES, MAX_EXTERNAL_PLUGIN_STATE_BYTES, MAX_SHELL_STATE_BYTES,
    MAX_WORKSPACE_STATE_FILE_BYTES, MAX_WORKSPACE_STATE_JSON_DEPTH, MAX_WORKSPACE_STATE_PLUGINS,
    WORKSPACE_STATE_FILE_NAME, WORKSPACE_STATE_SCHEMA_VERSION,
};

pub(crate) use self::store::{
    delete_workspace_state_file, WorkspaceStateLoadOutcome, WorkspaceStateStore,
};
