// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded device-local custom radial context menu storage (`context_menus.json`).

mod store;
mod types;

pub use self::types::{
    validate_context_menus_config, ContextMenuNode, ContextMenuNodeKind, ContextMenuProfile,
    ContextMenusConfig, ContextMenusSnapshot, CONTEXT_MENUS_FILE_NAME,
    CONTEXT_MENUS_SCHEMA_VERSION, MAX_CONTEXT_MENUS_FILE_BYTES, MAX_CONTEXT_MENU_DEPTH,
    MAX_CONTEXT_MENU_ICON_BYTES, MAX_CONTEXT_MENU_ID_BYTES, MAX_CONTEXT_MENU_LABEL_BYTES,
    MAX_CONTEXT_MENU_NODES_PER_PROFILE, MAX_CONTEXT_MENU_PROFILES, MAX_CONTEXT_MENU_RING_ITEMS,
    MAX_CONTEXT_MENU_SHORT_LABEL_BYTES,
};

pub(crate) use self::store::ContextMenuStore;
