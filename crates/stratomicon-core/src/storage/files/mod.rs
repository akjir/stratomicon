// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Local vault file discovery, four-way dispatch, raw-text persistence, binary reading,
//! and strict path containment for non-`.nom` vault files, folders, and plugin assets.

mod folders;
mod ops;
mod types;

pub use self::types::{
    DeletedFolder, FileHandlerPluginOption, FileHandlerPreferenceEntry, MovedVaultFile,
    OpenedVaultFile, RawTextFileDetail, RenamedFolder, VaultBinaryFile, VaultFileEntry,
    MAX_PLUGIN_ASSET_BYTES, MAX_VAULT_BINARY_BYTES,
};

pub(crate) use self::folders::{
    delete_contained_vault_folder, prepare_contained_folder_move, prepare_contained_folder_rename,
    rename_directory_on_disk,
};
pub(crate) use self::ops::{
    build_vault_file_entry, copy_non_nom_vault_file, delete_contained_vault_file,
    discover_vault_files, discover_vault_files_and_folders, ensure_contained_target_parent,
    ensure_safe_create_target_with_root, ensure_safe_move_target_with_root, extract_file_name,
    extract_folder_path, move_non_nom_vault_file, move_unindexed_nom_vault_file,
    read_bounded_bytes, read_bounded_raw_text, read_classification_sample,
    resolve_contained_vault_file_with_root, save_raw_text_in_vault,
};
pub(crate) use self::types::ResolvedFolderRename;
