// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin loading, trust policy, asset reading, and WASM execution on [`CoreBridge`].

use std::path::Path;

use serde_json::Value as JsonValue;
use stratomicon_core::{
    if_none_match_matches, parse_single_byte_range, ByteRangeResult, CoreError,
    CorePluginLoadReport, CorePluginWhitelist, PluginError, PluginOrigin, PluginPermission,
    ResolvedPluginAsset, MAX_HTTP_RANGE_CHUNK_BYTES, MAX_PLUGIN_ASSET_BYTES,
};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::files::ConditionalBinaryResponse;
use crate::plugins::PluginDescriptorDto;

/// Maximum host permission entries accepted in one [`CoreBridge::set_plugin_host_permissions`] call.
const MAX_HOST_PERMISSION_REQUESTS: usize = 32;

/// Selects whether a conditional plugin asset request returns body bytes (`Get`) or metadata only (`Head`).
#[derive(Clone, Copy, Eq, PartialEq)]
enum AssetReadMode {
    Get,
    Head,
}

impl CoreBridge {
    /// Loads bundled Core plugins from `directory` into the managed core plugin registry.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking or manifest loading fails.
    pub fn configure_core_plugins_dir(&self, directory: &Path) -> Result<usize, CoreBridgeError> {
        self.configure_core_plugins_dir_excluding(directory, &[])
    }

    /// Loads bundled Core plugins from `directory`, skipping plugin IDs matching `excluded_ids`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking or manifest loading fails.
    pub fn configure_core_plugins_dir_excluding(
        &self,
        directory: &Path,
        excluded_ids: &[&str],
    ) -> Result<usize, CoreBridgeError> {
        self.mutate_core("configure_core_plugins", |api| {
            api.configure_core_plugins_dir_excluding(directory, excluded_ids)
        })
    }

    /// Loads bundled Core plugins from `directory` verifying every candidate against `whitelist`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking or manifest/archive validation fails.
    pub fn configure_core_plugins_dir_verified(
        &self,
        directory: &Path,
        whitelist: &CorePluginWhitelist,
        excluded_ids: &[&str],
    ) -> Result<CorePluginLoadReport, CoreBridgeError> {
        self.mutate_core("configure_core_plugins_verified", |api| {
            api.configure_core_plugins_dir_verified(directory, whitelist, excluded_ids)
        })
    }

    /// Resolves a validated plugin asset off-lock for `HEAD` requests without reading or
    /// decompressing the asset body, returning both the response metadata and verified [`PluginOrigin`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing or disabled, or the asset is missing,
    /// escapes containment, or exceeds size bounds.
    pub fn head_plugin_asset_conditional_with_origin(
        &self,
        plugin_id: &str,
        asset_path: &str,
        if_none_match: Option<&str>,
        range_header: Option<&str>,
    ) -> Result<(ConditionalBinaryResponse, PluginOrigin), CoreBridgeError> {
        self.resolve_plugin_asset_conditional(
            plugin_id,
            asset_path,
            AssetReadMode::Head,
            if_none_match,
            range_header,
        )
    }

    /// Resolves a validated plugin asset off-lock for `HEAD` requests with zero body reads and
    /// bounded `304` / `206` / `416` semantics.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing or disabled, or the asset is missing,
    /// escapes containment, or exceeds size bounds.
    pub fn head_plugin_asset_conditional_with_range(
        &self,
        plugin_id: &str,
        asset_path: &str,
        if_none_match: Option<&str>,
        range_header: Option<&str>,
    ) -> Result<ConditionalBinaryResponse, CoreBridgeError> {
        self.head_plugin_asset_conditional_with_origin(
            plugin_id,
            asset_path,
            if_none_match,
            range_header,
        )
        .map(|(response, _)| response)
    }

    /// Executes a declared WASM plugin command under trust policy and sandbox limits without
    /// holding the core state mutex during module loading, file streaming, or guest execution.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin, command, policy, sandbox, or vault epoch check fails.
    pub fn invoke_plugin_command(
        &self,
        plugin_id: &str,
        command: &str,
        payload: &JsonValue,
    ) -> Result<JsonValue, CoreBridgeError> {
        let prepared = self.read_core("prepare_plugin_command", |core| {
            core.prepare_plugin_command(plugin_id, command, payload)
        })?;
        let response = prepared.execute()?;
        self.mutate_core("commit_plugin_command", |api| {
            api.commit_plugin_command(&prepared, &response)
        })?;
        Ok(response)
    }

    /// Lists all loaded plugins with origin, risk classification, and approval status.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn list_plugins(&self) -> Result<Vec<PluginDescriptorDto>, CoreBridgeError> {
        let descriptors = self.read_core("list_plugins", |core| Ok(core.list_plugins()))?;
        Ok(descriptors
            .into_iter()
            .map(PluginDescriptorDto::from)
            .collect())
    }

    /// Reads a validated plugin asset strictly contained within the plugin's root directory or
    /// `.nomp` archive without holding the core state mutex during disk or ZIP decompression I/O.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the asset is missing, invalid, or exceeds size limits.
    pub fn read_plugin_asset(
        &self,
        plugin_id: &str,
        asset_path: &str,
    ) -> Result<(Vec<u8>, &'static str), CoreBridgeError> {
        let (resolved, mime_type) = self.read_core("resolve_plugin_asset", |core| {
            core.resolve_plugin_asset(plugin_id, asset_path)
        })?;
        let bytes = resolved
            .read_bytes(MAX_PLUGIN_ASSET_BYTES)
            .map_err(CoreError::from)?;
        Ok((bytes, mime_type))
    }

    /// Reads a validated plugin asset off-lock with zero-read `ETag` / `304 Not Modified` short-circuiting.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing or disabled, or the asset is missing,
    /// escapes containment, or exceeds size bounds.
    pub fn read_plugin_asset_conditional(
        &self,
        plugin_id: &str,
        asset_path: &str,
        if_none_match: Option<&str>,
    ) -> Result<ConditionalBinaryResponse, CoreBridgeError> {
        self.read_plugin_asset_conditional_with_range(plugin_id, asset_path, if_none_match, None)
    }

    /// Reads a validated plugin asset off-lock with zero-read `304 Not Modified`, zero-read `416`,
    /// bounded HTTP `Range` (`206 Partial Content`), and verified [`PluginOrigin`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing or disabled, or the asset is missing,
    /// escapes containment, or exceeds size bounds.
    pub fn read_plugin_asset_conditional_with_origin(
        &self,
        plugin_id: &str,
        asset_path: &str,
        if_none_match: Option<&str>,
        range_header: Option<&str>,
    ) -> Result<(ConditionalBinaryResponse, PluginOrigin), CoreBridgeError> {
        self.resolve_plugin_asset_conditional(
            plugin_id,
            asset_path,
            AssetReadMode::Get,
            if_none_match,
            range_header,
        )
    }

    /// Reads a validated plugin asset off-lock with zero-read `304 Not Modified`, zero-read `416`,
    /// and bounded HTTP `Range` (`206 Partial Content` / `416 Range Not Satisfiable`) support.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing or disabled, or the asset is missing,
    /// escapes containment, or exceeds size bounds.
    pub fn read_plugin_asset_conditional_with_range(
        &self,
        plugin_id: &str,
        asset_path: &str,
        if_none_match: Option<&str>,
        range_header: Option<&str>,
    ) -> Result<ConditionalBinaryResponse, CoreBridgeError> {
        self.read_plugin_asset_conditional_with_origin(
            plugin_id,
            asset_path,
            if_none_match,
            range_header,
        )
        .map(|(response, _)| response)
    }

    /// Verifies that `plugin_id` is active and holds an explicit hash-pinned approval for `permission`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is inactive, undeclared, or unapproved.
    pub fn require_plugin_host_permission(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> Result<(), CoreBridgeError> {
        self.read_core("require_plugin_host_permission", |core| {
            core.require_plugin_host_permission(plugin_id, permission)
        })
    }

    /// Enables or disables external plugin activation globally and returns the refreshed plugin list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when state locking or `config.nom` persistence fails.
    pub fn set_allow_external_plugins(
        &self,
        allowed: bool,
    ) -> Result<Vec<PluginDescriptorDto>, CoreBridgeError> {
        let descriptors = self.mutate_core("set_allow_external_plugins", |api| {
            api.set_allow_external_plugins(allowed)
        })?;
        Ok(descriptors
            .into_iter()
            .map(PluginDescriptorDto::from)
            .collect())
    }

    /// Toggles global WASM execution across all plugins and returns the refreshed plugin list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when state locking or `config.nom` persistence fails.
    pub fn set_global_wasm_enabled(
        &self,
        enabled: bool,
    ) -> Result<Vec<PluginDescriptorDto>, CoreBridgeError> {
        let descriptors = self.mutate_core("set_global_wasm_enabled", |api| {
            api.set_global_wasm_enabled(enabled)
        })?;
        Ok(descriptors
            .into_iter()
            .map(PluginDescriptorDto::from)
            .collect())
    }

    /// Enables or disables a registered plugin and persists the choice to `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing, required, or persistence fails.
    pub fn set_plugin_enabled(
        &self,
        plugin_id: &str,
        enabled: bool,
    ) -> Result<PluginDescriptorDto, CoreBridgeError> {
        self.mutate_core("set_plugin_enabled", |api| {
            api.set_plugin_enabled(plugin_id, enabled)
        })
        .map(PluginDescriptorDto::from)
    }

    /// Grants or revokes hash-pinned desktop host permissions (`system_fs:*`, `os:launch`) for a plugin.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing, a permission token is invalid or
    /// undeclared, the permission list exceeds the bounded request limit, or state
    /// locking/persistence fails.
    pub fn set_plugin_host_permissions(
        &self,
        plugin_id: &str,
        permission_names: &[String],
    ) -> Result<PluginDescriptorDto, CoreBridgeError> {
        let parsed = parse_host_permissions(permission_names)?;
        self.mutate_core("set_plugin_host_permissions", |api| {
            api.set_plugin_host_permissions(plugin_id, &parsed)
        })
        .map(PluginDescriptorDto::from)
    }

    /// Grants or revokes explicit WASM execution approval for an external plugin.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin identifier does not exist or state locking fails.
    pub fn set_plugin_wasm_approval(
        &self,
        plugin_id: &str,
        approved: bool,
    ) -> Result<PluginDescriptorDto, CoreBridgeError> {
        self.mutate_core("set_plugin_wasm_approval", |api| {
            api.set_plugin_wasm_approval(plugin_id, approved)
        })
        .map(PluginDescriptorDto::from)
    }

    /// Resolves and serves a plugin asset off-lock for either `GET` or `HEAD`, short-circuiting
    /// `304`, `HEAD`, and `416` strictly from metadata before reading or decompressing bytes.
    fn resolve_plugin_asset_conditional(
        &self,
        plugin_id: &str,
        asset_path: &str,
        mode: AssetReadMode,
        if_none_match: Option<&str>,
        range_header: Option<&str>,
    ) -> Result<(ConditionalBinaryResponse, PluginOrigin), CoreBridgeError> {
        let (resolved, content_type) = self.read_core("resolve_plugin_asset", |core| {
            core.resolve_plugin_asset(plugin_id, asset_path)
        })?;
        let origin = resolved.origin();
        let response = evaluate_plugin_asset_conditional(
            &resolved,
            content_type,
            mode,
            if_none_match,
            range_header,
        )?;
        Ok((response, origin))
    }
}

/// Evaluates `If-None-Match`, `Range`, and `HEAD`/`GET` against a resolved plugin asset off-lock.
fn evaluate_plugin_asset_conditional(
    resolved: &ResolvedPluginAsset,
    content_type: &'static str,
    mode: AssetReadMode,
    if_none_match: Option<&str>,
    range_header: Option<&str>,
) -> Result<ConditionalBinaryResponse, CoreBridgeError> {
    let (etag, total_size) = resolved
        .stat_etag_and_size(MAX_PLUGIN_ASSET_BYTES)
        .map_err(CoreError::from)?;
    if if_none_match_matches(if_none_match, &etag) {
        return Ok(ConditionalBinaryResponse::NotModified { etag });
    }

    if let Some(raw_range) = range_header {
        let max_chunk = u64::try_from(MAX_HTTP_RANGE_CHUNK_BYTES).unwrap_or(2 * 1024 * 1024);
        match parse_single_byte_range(raw_range, total_size, max_chunk) {
            ByteRangeResult::Ignore => {}
            ByteRangeResult::Unsatisfiable => {
                return Ok(ConditionalBinaryResponse::RangeNotSatisfiable { total_size });
            }
            ByteRangeResult::Satisfied { end, start } => {
                if mode == AssetReadMode::Head {
                    return Ok(ConditionalBinaryResponse::PartialHead {
                        content_type,
                        end,
                        etag,
                        start,
                        total_size,
                    });
                }
                let expected_len = usize::try_from(end.saturating_sub(start).saturating_add(1))
                    .unwrap_or(MAX_HTTP_RANGE_CHUNK_BYTES);
                let body = resolved
                    .read_range(start, expected_len, MAX_PLUGIN_ASSET_BYTES)
                    .map_err(CoreError::from)?;
                if body.is_empty() {
                    return Ok(ConditionalBinaryResponse::RangeNotSatisfiable { total_size });
                }
                let actual_end =
                    start.saturating_add(u64::try_from(body.len()).unwrap_or(1).saturating_sub(1));
                return Ok(ConditionalBinaryResponse::Partial {
                    body,
                    content_type,
                    end: actual_end,
                    etag,
                    start,
                    total_size,
                });
            }
        }
    }

    if mode == AssetReadMode::Head {
        return Ok(ConditionalBinaryResponse::Head {
            content_type,
            etag,
            supports_ranges: true,
            total_size,
        });
    }
    let body = resolved
        .read_bytes(MAX_PLUGIN_ASSET_BYTES)
        .map_err(CoreError::from)?;
    Ok(ConditionalBinaryResponse::Full {
        body,
        content_type,
        etag,
        supports_ranges: true,
    })
}

/// Validates request bounds and parses raw host permission names before locking core state.
fn parse_host_permissions(
    permission_names: &[String],
) -> Result<Vec<PluginPermission>, CoreBridgeError> {
    if permission_names.len() > MAX_HOST_PERMISSION_REQUESTS {
        return Err(CoreBridgeError::Core(CoreError::Plugin(
            PluginError::PermissionDenied {
                permission: "limit_exceeded",
            },
        )));
    }
    let mut parsed = Vec::with_capacity(permission_names.len().min(MAX_HOST_PERMISSION_REQUESTS));
    for raw in permission_names {
        let Some(permission) = PluginPermission::from_str_name(raw.trim()) else {
            return Err(CoreBridgeError::Core(CoreError::Plugin(
                PluginError::PermissionDenied {
                    permission: "unknown",
                },
            )));
        };
        parsed.push(permission);
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    use stratomicon_core::{MutationSource, RuntimeMode};

    use super::*;

    fn unique_plugin_test_dir(prefix: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let serial = COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "stratomicon-protocol-plugin-{prefix}-{}-{serial}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create temp plugin dir");
        path
    }

    fn setup_plugin_asset_fixture() -> (PathBuf, CoreBridge) {
        let root = unique_plugin_test_dir("range");
        let plugin_dir = root.join("range-core");
        fs::create_dir_all(plugin_dir.join("ui")).expect("create ui dir");
        fs::write(
            plugin_dir.join("plugin.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 7rAnGe0001 2026-12-06T00:00:00Z {\n",
                "    plugin_spec 0.4.0\n",
                "    id range-core\n",
                "    name \"Range core\"\n",
                "    version 0.1.0\n",
                "    description \"Plugin asset byte-range fixture.\"\n",
                "    origin core\n",
                "    required true\n",
                "}\n",
            ),
        )
        .expect("write plugin.nom");
        fs::write(
            plugin_dir.join("ui/alphabet.js"),
            b"abcdefghijklmnopqrstuvwxyz",
        )
        .expect("write alphabet asset");
        fs::write(plugin_dir.join("ui/empty.txt"), b"").expect("write empty asset");
        let mut large = vec![0u8; MAX_HTTP_RANGE_CHUNK_BYTES + 64];
        for (index, byte) in large.iter_mut().enumerate() {
            *byte = u8::try_from(index % 251).expect("modulo fits u8");
        }
        fs::write(plugin_dir.join("ui/large.bin"), &large).expect("write large asset");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let loaded = bridge
            .configure_core_plugins_dir(&root)
            .expect("load fixture core plugin");
        assert_eq!(loaded, 1);
        (root, bridge)
    }

    fn extract_full_etag(response: ConditionalBinaryResponse, expected_body: &[u8]) -> String {
        assert!(matches!(
            response,
            ConditionalBinaryResponse::Full {
                supports_ranges: true,
                content_type: "text/javascript; charset=utf-8",
                ..
            }
        ));
        let (body, etag) = match response {
            ConditionalBinaryResponse::Full { body, etag, .. } => Some((body, etag)),
            ConditionalBinaryResponse::Head { .. }
            | ConditionalBinaryResponse::NotModified { .. }
            | ConditionalBinaryResponse::Partial { .. }
            | ConditionalBinaryResponse::PartialHead { .. }
            | ConditionalBinaryResponse::RangeNotSatisfiable { .. } => None,
        }
        .expect("expected Full 200 response");
        assert_eq!(body.as_slice(), expected_body);
        etag
    }

    #[test]
    fn read_plugin_asset_conditional_with_range_handles_200_304_and_basic_206_ranges() {
        let (root, bridge) = setup_plugin_asset_fixture();
        let alphabet = b"abcdefghijklmnopqrstuvwxyz";

        let full = bridge
            .read_plugin_asset_conditional("range-core", "ui/alphabet.js", None)
            .expect("full read via read_plugin_asset_conditional");
        let etag = extract_full_etag(full, alphabet);

        // 304 NotModified (strong ETag, weak ETag, wildcard, and precedence over Range)
        let weak_etag = format!("W/{etag}");
        for validator in [etag.as_str(), weak_etag.as_str(), "*"] {
            assert_eq!(
                bridge
                    .read_plugin_asset_conditional_with_range(
                        "range-core",
                        "ui/alphabet.js",
                        Some(validator),
                        Some("bytes=0-3"),
                    )
                    .expect("matching If-None-Match"),
                ConditionalBinaryResponse::NotModified { etag: etag.clone() }
            );
        }

        // 206 Partial: closed, open-ended, suffix, and oversized suffix
        let range_cases: [(&str, u64, u64, &[u8]); 4] = [
            ("bytes=0-3", 0, 3, b"abcd"),
            ("bytes=22-", 22, 25, b"wxyz"),
            ("bytes=-4", 22, 25, b"wxyz"),
            ("bytes=-999", 0, 25, alphabet),
        ];
        for (header, start, end, expected_slice) in range_cases {
            let response = bridge
                .read_plugin_asset_conditional_with_range(
                    "range-core",
                    "ui/alphabet.js",
                    Some("\"stale\""),
                    Some(header),
                )
                .expect("valid byte range");
            assert_eq!(
                response,
                ConditionalBinaryResponse::Partial {
                    body: expected_slice.to_vec(),
                    content_type: "text/javascript; charset=utf-8",
                    end,
                    etag: etag.clone(),
                    start,
                    total_size: 26,
                },
                "unexpected 206 payload for `{header}`"
            );
        }

        // Ignored / malformed / multi-range headers fall back to Full 200 with supports_ranges: true
        for ignored in ["items=0-3", "bytes=0-1, 2-3", "bytes=10-5"] {
            let response = bridge
                .read_plugin_asset_conditional_with_range(
                    "range-core",
                    "ui/alphabet.js",
                    None,
                    Some(ignored),
                )
                .expect("ignored range must return Full 200");
            assert_eq!(
                response,
                ConditionalBinaryResponse::Full {
                    body: alphabet.to_vec(),
                    content_type: "text/javascript; charset=utf-8",
                    etag: etag.clone(),
                    supports_ranges: true,
                },
                "expected Full 200 fallback for `{ignored}`"
            );
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_plugin_asset_conditional_with_range_clamps_large_assets_and_handles_416() {
        let (root, bridge) = setup_plugin_asset_fixture();

        // 206 Partial clamped to MAX_HTTP_RANGE_CHUNK_BYTES on large asset
        let clamped = bridge
            .read_plugin_asset_conditional_with_range(
                "range-core",
                "ui/large.bin",
                None,
                Some("bytes=10-"),
            )
            .expect("clamped large byte range");
        let (body, start, end, total_size) = match clamped {
            ConditionalBinaryResponse::Partial {
                body,
                end,
                start,
                total_size,
                ..
            } => Some((body, start, end, total_size)),
            ConditionalBinaryResponse::Full { .. }
            | ConditionalBinaryResponse::Head { .. }
            | ConditionalBinaryResponse::NotModified { .. }
            | ConditionalBinaryResponse::PartialHead { .. }
            | ConditionalBinaryResponse::RangeNotSatisfiable { .. } => None,
        }
        .expect("expected clamped Partial 206 response");

        let expected_total = u64::try_from(MAX_HTTP_RANGE_CHUNK_BYTES + 64).expect("u64");
        let expected_end = 10 + u64::try_from(MAX_HTTP_RANGE_CHUNK_BYTES).expect("u64") - 1;
        assert_eq!(start, 10);
        assert_eq!(end, expected_end);
        assert_eq!(total_size, expected_total);
        assert_eq!(body.len(), MAX_HTTP_RANGE_CHUNK_BYTES);
        assert_eq!(body[0], 10);
        assert_eq!(
            body[MAX_HTTP_RANGE_CHUNK_BYTES - 1],
            u8::try_from((10 + MAX_HTTP_RANGE_CHUNK_BYTES - 1) % 251).expect("u8")
        );

        // 416 RangeNotSatisfiable
        for unsatisfiable in ["bytes=26-30", "bytes=100-", "bytes=-0"] {
            assert_eq!(
                bridge
                    .read_plugin_asset_conditional_with_range(
                        "range-core",
                        "ui/alphabet.js",
                        None,
                        Some(unsatisfiable),
                    )
                    .expect("unsatisfiable range"),
                ConditionalBinaryResponse::RangeNotSatisfiable { total_size: 26 },
                "expected 416 for `{unsatisfiable}`"
            );
        }
        assert_eq!(
            bridge
                .read_plugin_asset_conditional_with_range(
                    "range-core",
                    "ui/empty.txt",
                    None,
                    Some("bytes=0-0"),
                )
                .expect("empty asset range"),
            ConditionalBinaryResponse::RangeNotSatisfiable { total_size: 0 }
        );

        // Zero-body HEAD short-circuits for full, ranged, 304, and 416 responses
        let head_full = bridge
            .head_plugin_asset_conditional_with_range("range-core", "ui/alphabet.js", None, None)
            .expect("head full");
        let head_etag = match &head_full {
            ConditionalBinaryResponse::Head {
                content_type: "text/javascript; charset=utf-8",
                etag,
                supports_ranges: true,
                total_size: 26,
            } => Some(etag.clone()),
            ConditionalBinaryResponse::Full { .. }
            | ConditionalBinaryResponse::Head { .. }
            | ConditionalBinaryResponse::NotModified { .. }
            | ConditionalBinaryResponse::Partial { .. }
            | ConditionalBinaryResponse::PartialHead { .. }
            | ConditionalBinaryResponse::RangeNotSatisfiable { .. } => None,
        }
        .expect("expected Head 200 response");
        assert_eq!(
            bridge
                .head_plugin_asset_conditional_with_range(
                    "range-core",
                    "ui/alphabet.js",
                    Some(&head_etag),
                    Some("bytes=0-3"),
                )
                .expect("head 304"),
            ConditionalBinaryResponse::NotModified {
                etag: head_etag.clone()
            }
        );
        assert_eq!(
            bridge
                .head_plugin_asset_conditional_with_range(
                    "range-core",
                    "ui/alphabet.js",
                    None,
                    Some("bytes=0-3"),
                )
                .expect("head 206"),
            ConditionalBinaryResponse::PartialHead {
                content_type: "text/javascript; charset=utf-8",
                end: 3,
                etag: head_etag,
                start: 0,
                total_size: 26,
            }
        );
        assert_eq!(
            bridge
                .head_plugin_asset_conditional_with_range(
                    "range-core",
                    "ui/alphabet.js",
                    None,
                    Some("bytes=100-200"),
                )
                .expect("head 416"),
            ConditionalBinaryResponse::RangeNotSatisfiable { total_size: 26 }
        );

        let _ = fs::remove_dir_all(&root);
    }
}
