// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Open-vault storage container ([`OpenVault`]), vault snapshot contracts, and known-vault registry.

pub(crate) mod registry;

mod open_vault;

pub use self::open_vault::VaultSnapshot;
pub use self::registry::{
    VaultEntry, VaultMutationResult, VaultRegistrySnapshot, MAX_KNOWN_VAULTS, MAX_VAULT_NAME_BYTES,
};
pub use crate::storage::index::{BuiltIndexRebuild, PreparedIndexRebuild};

pub(crate) use self::open_vault::{OpenVault, VaultRuntimeStateTarget};
