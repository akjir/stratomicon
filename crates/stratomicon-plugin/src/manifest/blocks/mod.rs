// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Section block decoders (`ui`, `ui_slot`, `wasm`, `file_handler`, `entity_handler`,
//! `block_handler`, `ruleset_file`, `vault_seed`, `config_section`, `sync`) and shared field
//! argument extractors for `plugin.nom` manifests.

pub(crate) mod args;
mod handler_blocks;
mod runtime_blocks;
mod ui_blocks;

pub(crate) use self::args::{
    mark_unique_field, parse_bool_argument, single_bare_argument, single_quoted_argument,
};
pub(crate) use self::handler_blocks::{
    parse_block_handler_block, parse_entity_handler_block, parse_file_handler_block,
    parse_link_handler_block, parse_thumbnail_provider_block,
};
pub(crate) use self::runtime_blocks::{
    parse_config_section_block, parse_ruleset_file_block, parse_sync_block, parse_vault_seed_block,
    parse_view_file_block, parse_wasm_block,
};
pub(crate) use self::ui_blocks::{parse_ui_block, parse_ui_slot_block};
