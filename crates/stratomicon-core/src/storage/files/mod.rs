// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Local vault filesystem store ([`FileStore`]), file discovery, four-way dispatch, raw-text
//! persistence, binary reading, and strict path containment for vault files and folders.

mod file_store;
mod folders;
mod media_probe;
mod ops;
mod types;

pub use self::media_probe::probe_opened_media_file;
pub use self::types::{
    CopiedFolder, DeletedFolder, FileHandlerPluginOption, FileHandlerPreferenceEntry,
    LinkHandlerPluginOption, LinkHandlerPreferenceEntry, MovedVaultFile, OpenedVaultFile,
    RawTextFileDetail, RenamedFolder, SystemFileDispatch, VaultBinaryFile, VaultContainmentCheck,
    VaultFileEntry, VaultFileFilter, VaultFilePage, DEFAULT_VAULT_FILES_PAGE_LIMIT,
    MAX_COPY_FOLDER_BYTES, MAX_COPY_FOLDER_FILES, MAX_PLUGIN_ASSET_BYTES, MAX_VAULT_BINARY_BYTES,
    MAX_VAULT_FILES_PAGE_LIMIT, MAX_VAULT_LISTED_FILES, MAX_VAULT_STREAM_IMPORT_BYTES,
};

pub(crate) use self::file_store::{ensure_vault_directories, FileStore};
pub(crate) use self::media_probe::probe_opened_media_file_with_sample;
pub(crate) use self::ops::{
    ensure_contained_target_parent, extract_file_name, extract_folder_path,
    is_strictly_contained_non_hidden_path,
};
