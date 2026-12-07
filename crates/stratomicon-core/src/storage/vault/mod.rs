// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind local vault filesystem coordinator, entity/folder operations, and known-vault registry.

pub(crate) mod registry;

mod entities;
mod folders;
mod helpers;
mod service;

pub use self::folders::{BuiltIndexRebuild, PreparedIndexRebuild};
pub use self::helpers::VaultSnapshot;
pub use self::registry::{
    VaultEntry, VaultMutationResult, VaultRegistrySnapshot, MAX_KNOWN_VAULTS, MAX_VAULT_NAME_BYTES,
};

pub(crate) use self::helpers::{ensure_vault_directories, ExternalNomReconcile};
pub(crate) use self::service::VaultService;
