// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault image hierarchical tag domain models, sidecar resolution, streaming embedded XMP
//! extraction, Immich-compatible `.xmp` sidecar persistence, and optional embedded XMP writing.

mod containers;
mod persist;
mod sidecar_ops;
mod types;

pub use self::types::{
    BatchFileTagFailure, BatchUpdateVaultFileTagsResult, FileTagSource, ImageTagStorageMode,
    VaultFileTagDetail, VaultFileTagFilter, VaultFileTagSummary, VaultFileTagsListing,
    VaultTagCount, MAX_BATCH_FILE_TAG_PATHS,
};

pub(crate) use self::persist::persist_vault_image_tags;
pub(crate) use self::sidecar_ops::{
    copy_companion_sidecars_if_present, delete_companion_sidecars_if_present,
    extract_vault_image_tags_from_paths, inspect_vault_image_tags_on_disk,
    is_paired_xmp_sidecar_on_disk, move_companion_sidecars_if_present,
};
pub(crate) use self::types::PreparedVaultFileTags;
