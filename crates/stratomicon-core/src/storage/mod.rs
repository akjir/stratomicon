// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Local vault filesystem storage, atomic file utilities, disposable `SQLite` index, and vault service.

pub(crate) mod files;
pub(crate) mod fs_util;
pub(crate) mod index;
pub(crate) mod vault;
