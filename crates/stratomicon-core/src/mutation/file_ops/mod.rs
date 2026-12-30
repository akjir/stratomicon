// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Raw non-`.nom` text edits and structural vault file/folder lifecycle operations executed
//! through [`super::coordinator::MutationCoordinator`].

mod folder_ops;
mod raw_text_ops;
mod vault_file_ops;

/// Minimal entity summary metadata emitted when copying a valid `.nom` file.
pub(super) struct CopiedEntityMeta {
    pub(super) block_count: usize,
    pub(super) entity_directive: String,
    pub(super) entity_id: String,
    pub(super) modified: String,
    pub(super) title: String,
}
