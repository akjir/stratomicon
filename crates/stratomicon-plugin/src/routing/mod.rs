// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault file dispatch classifier, non-`.nom` file-handler routing, external link/path-handler
//! routing, and `.nom` entity/block Web Component handler precedence.

pub(crate) mod classifier;
pub(crate) mod file;
pub(crate) mod link;
pub(crate) mod nom;
pub(crate) mod thumbnail;
