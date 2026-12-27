// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin package sources (unpacked directories and `.nomp` ZIP archives), `SemVer` 2.0.0
//! precedence, and first-party Core plugin SHA-256 allowlist verification.

pub(crate) mod archive;
pub(crate) mod directory;
pub(crate) mod safe_fs;
pub(crate) mod version;
pub(crate) mod whitelist;
mod zip_codec;

pub use self::archive::{
    has_nomp_extension, NompArchive, MAX_ARCHIVE_ENTRIES, MAX_ARCHIVE_FILE_BYTES,
    MAX_ARCHIVE_UNCOMPRESSED_BYTES, PLUGIN_PACKAGE_EXTENSION, PLUGIN_PACKAGE_MIME_TYPE,
};
pub use self::directory::{
    compute_directory_package_sha256, ConditionalPluginAssetRead, PluginPackageFormat,
};
pub use self::version::{PluginVersion, MAX_VERSION_BYTES};
pub use self::whitelist::{
    CorePluginLoadReport, CorePluginWhitelist, CorePluginWhitelistEntry, RejectedCorePlugin,
};
