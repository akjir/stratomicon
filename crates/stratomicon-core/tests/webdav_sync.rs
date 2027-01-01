// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end RFC 4918 `WebDAV` protocol, security/redaction, fault-injection, 3-device sync,
//! compact CI soak, and `--release` long-term multi-device soak tests against an embedded local
//! `axum` `WebDAV` server.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet};
    use std::fs;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::path::{Path, PathBuf};
    use std::process;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread;
    use std::time::{Duration, Instant};

    use stratomicon_core::{
        shared_plugin_settings_remote_path, AcknowledgedMeta, AppendBlockRequest, ArgumentToken,
        BlockMember, BlockNode, BlockUpdatePatch, ConfigureWebDavSyncRequest, CoreApi, CoreError,
        CoreEvent, CreateEntityRequest, DeleteBlockRequest, EntityFilter, FieldNode,
        InMemoryCredentialStore, IndexHealthStatus, MutationSource, NewBlockInput, NomUtcTimestamp,
        PutCondition, ReconcileInput, ReconcileResult, RemoteError, ResolveSyncConflictRequest,
        Revision, RuntimeMode, SecretString, SettingsBucket, SettingsScope, SettingsValue,
        SettingsWriteOptions, SimulatedClock, SyncBlockMergeChoice, SyncConflictResolutionStrategy,
        SyncCredentialProvider, SyncEngine, SyncEngineConfig, SyncError, SyncHandler, SyncRemote,
        TestWebDavConnectionRequest, UpdateBlockRequest, WebDavAuth, WebDavConfig, WebDavRemote,
        WebDavSyncMode, LOCAL_SETTINGS_FILE_NAME, MIN_WEBDAV_CONNECT_TIMEOUT_MS,
        MIN_WEBDAV_REQUEST_TIMEOUT_MS, SHARED_VAULT_SETTINGS_REMOTE_PATH,
    };
    use stratomicon_library::nom_base::parse_nom_base_str;

    use crate::webdav_server::{ExpectedAuth, InjectedFault, TestWebDavServer, XmlNamespaceMode};

    const NON_DOC_CORE_PLUGINS: [&str; 9] = [
        "app-gallery",
        "app-graph",
        "app-infobox",
        "app-log",
        "app-media",
        "app-pdf",
        "app-screenshot",
        "app-sync",
        "app-table",
    ];

    static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

    fn repo_core_plugins_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
    }

    fn utc(raw: &str) -> NomUtcTimestamp {
        NomUtcTimestamp::parse_strict(raw).expect("valid NOM UTC timestamp")
    }

    /// RAII temporary workspace directory cleaned up on drop.
    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "stratomicon-webdav-sync-{label}-{}-{seq}",
                process::id()
            ));
            if path.exists() {
                let _ = fs::remove_dir_all(&path);
            }
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    /// Deterministic xorshift64* PRNG so multi-device soak runs are 100% reproducible.
    struct SeededRng {
        state: u64,
    }

    impl SeededRng {
        fn new(seed: u64) -> Self {
            Self { state: seed.max(1) }
        }

        fn next_u64(&mut self) -> u64 {
            let mut x = self.state;
            x ^= x >> 12;
            x ^= x << 25;
            x ^= x >> 27;
            self.state = x;
            x.wrapping_mul(0x2545_F491_4F6C_DD1D)
        }

        fn next_usize(&mut self, bound: usize) -> usize {
            if bound == 0 {
                return 0;
            }
            usize::try_from(self.next_u64() % u64::try_from(bound).unwrap_or(1)).unwrap_or(0)
        }
    }

    /// One independent device backed by its own `CoreApi`, `SQLite` index, `settings.json`, and `SimulatedClock`.
    struct WebDavDevice {
        clock: SimulatedClock,
        core: CoreApi,
        engine: SyncEngine,
        name: String,
        remote: WebDavRemote,
        vault_dir: PathBuf,
    }

    impl WebDavDevice {
        fn new(
            root: &Path,
            name: &str,
            endpoint_url: &str,
            base_path: &str,
            auth: WebDavAuth,
            initial_time: NomUtcTimestamp,
            sync_config: SyncEngineConfig,
        ) -> Self {
            let device_root = root.join(name);
            let vault_dir = device_root.join("vault");
            let settings_path = device_root.join(LOCAL_SETTINGS_FILE_NAME);
            fs::create_dir_all(&vault_dir).expect("create device vault dir");

            let clock = SimulatedClock::new(initial_time);
            let mut core = CoreApi::with_clock(RuntimeMode::LocalVault, Arc::new(clock.clone()));
            core.configure_settings_path(&settings_path)
                .expect("configure device settings.json");
            core.configure_core_plugins_dir_excluding(
                &repo_core_plugins_dir(),
                &NON_DOC_CORE_PLUGINS,
            )
            .expect("load app-docs core plugin");
            let _ = core
                .open_vault(&vault_dir.to_string_lossy(), false)
                .expect("open device vault");

            let webdav_cfg = WebDavConfig {
                allow_insecure_local_http: true,
                base_path: base_path.to_owned(),
                connect_timeout_ms: 2_000,
                enabled: true,
                endpoint_url: endpoint_url.to_owned(),
                max_retries: 3,
                request_timeout_ms: 5_000,
                retry_base_delay_ms: 10,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                username: match &auth {
                    WebDavAuth::Basic { username, .. } => Some(username.clone()),
                    WebDavAuth::Bearer { .. } | WebDavAuth::None => None,
                },
            };
            let remote = WebDavRemote::new(webdav_cfg, auth).expect("construct WebDavRemote");
            Self {
                clock,
                core,
                engine: SyncEngine::with_config(sync_config),
                name: name.to_owned(),
                remote,
                vault_dir,
            }
        }

        fn sync(&mut self) -> Result<stratomicon_core::SyncCycleSummary, CoreError> {
            self.core
                .trigger_sync_with_engine(&self.engine, &self.remote, "test")
        }
    }

    fn quoted_field(name: &str, value: &str) -> FieldNode {
        FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::QuotedString(value.to_owned())],
            name: name.to_owned(),
            span: None,
        }
    }

    fn bare_field(name: &str, value: &str) -> FieldNode {
        FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord(value.to_owned())],
            name: name.to_owned(),
            span: None,
        }
    }

    fn text_block(id: &str, body: &str, modified: NomUtcTimestamp) -> BlockNode {
        BlockNode {
            attributes: BTreeMap::new(),
            children: vec![BlockMember::Field(quoted_field("body", body))],
            directive: "text".to_owned(),
            id: id.to_owned(),
            modified: Some(modified),
            span: None,
        }
    }

    fn doc_create_request(relative_path: &str, blocks: Vec<BlockNode>) -> CreateEntityRequest {
        CreateEntityRequest {
            attributes: BTreeMap::new(),
            blocks,
            directive: "document".to_owned(),
            fields: vec![bare_field("doc_spec", "0.1.0")],
            relative_path: Some(relative_path.to_owned()),
            title: String::new(),
        }
    }

    fn body_patch(body: &str) -> BlockUpdatePatch {
        BlockUpdatePatch {
            attributes: None,
            remove_attributes: Vec::new(),
            set_attributes: BTreeMap::new(),
            children: None,
            directive: None,
            remove_fields: Vec::new(),
            set_fields: vec![quoted_field("body", body)],
        }
    }

    /// Recursively collects all visible vault files (excluding `.stratomicon/` and hidden paths)
    /// along with their exact bytes, and asserts zero orphaned `.tmp` files anywhere in the vault.
    fn collect_visible_vault_files_and_check_no_tmp(
        vault_root: &Path,
    ) -> BTreeMap<String, Vec<u8>> {
        let mut files = BTreeMap::new();
        walk_vault(vault_root, vault_root, &mut files);
        files
    }

    fn walk_vault(vault_root: &Path, current: &Path, out: &mut BTreeMap<String, Vec<u8>>) {
        let entries = fs::read_dir(current).expect("read vault directory");
        for entry in entries {
            let entry = entry.expect("dir entry");
            let path = entry.path();
            let file_name = entry.file_name().to_string_lossy().into_owned();
            let file_type = entry.file_type().expect("file type");
            assert!(
                !Path::new(&file_name)
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("tmp")),
                "found orphaned temporary file in vault: {}",
                path.display()
            );
            if file_type.is_dir() {
                if file_name.starts_with('.') {
                    // Still inspect .stratomicon/ for orphan .tmp files!
                    check_no_tmp_under_hidden(&path);
                    continue;
                }
                walk_vault(vault_root, &path, out);
            } else if file_type.is_file() {
                if file_name.starts_with('.') {
                    continue;
                }
                let rel = path
                    .strip_prefix(vault_root)
                    .expect("strip vault root")
                    .to_string_lossy()
                    .replace('\\', "/");
                let bytes = fs::read(&path).expect("read vault file");
                out.insert(rel, bytes);
            }
        }
    }

    fn check_no_tmp_under_hidden(dir: &Path) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            assert!(
                !Path::new(&name)
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("tmp")),
                "found orphaned temporary file in metadata dir: {}",
                path.display()
            );
            if path.is_dir() {
                check_no_tmp_under_hidden(&path);
            }
        }
    }

    /// Verifies strict per-device integrity (`IndexHealthStatus::Current`, valid `.nom` files,
    /// zero duplicate entity IDs, zero duplicate block IDs, zero orphan `.tmp` files, zero open conflicts).
    fn assert_device_healthy_and_clean(device: &WebDavDevice) -> BTreeMap<String, Vec<u8>> {
        let health = device.core.get_index_health().expect("read index health");
        assert_eq!(
            health.status,
            IndexHealthStatus::Current,
            "device '{}' index health must be Current (got {:?})",
            device.name,
            health
        );
        let conflicts = device
            .core
            .list_sync_conflicts()
            .expect("list sync conflicts");
        assert!(
            conflicts.is_empty(),
            "device '{}' still has unresolved conflicts: {conflicts:?}",
            device.name
        );

        let visible_files = collect_visible_vault_files_and_check_no_tmp(&device.vault_dir);
        let mut seen_entity_ids = BTreeSet::new();
        for (rel_path, bytes) in &visible_files {
            if std::path::Path::new(rel_path)
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("nom"))
            {
                let text = std::str::from_utf8(bytes).expect(".nom must be valid UTF-8");
                let parsed = parse_nom_base_str(text).expect(".nom must satisfy NOM Base 1.0.0");
                assert!(
                    seen_entity_ids.insert(parsed.entity.id.clone()),
                    "device '{}' has duplicate entity ID '{}' at '{rel_path}'",
                    device.name,
                    parsed.entity.id
                );
                let mut seen_block_ids = BTreeSet::new();
                for block in &parsed.entity.blocks {
                    assert!(
                        seen_block_ids.insert(block.id.clone()),
                        "device '{}' has duplicate block ID '{}' in '{rel_path}'",
                        device.name,
                        block.id
                    );
                }
            }
        }
        visible_files
    }

    /// Verifies 100% byte-identical convergence and matching SHA-256 revisions across all devices.
    fn assert_all_devices_converged(devices: &[WebDavDevice]) {
        assert!(!devices.is_empty());
        let snapshots: Vec<BTreeMap<String, Vec<u8>>> = devices
            .iter()
            .map(assert_device_healthy_and_clean)
            .collect();
        let reference = &snapshots[0];
        for (idx, snapshot) in snapshots.iter().enumerate().skip(1) {
            let ref_keys: BTreeSet<&String> = reference.keys().collect();
            let cur_keys: BTreeSet<&String> = snapshot.keys().collect();
            assert_eq!(
                cur_keys, ref_keys,
                "device '{}' file set diverged from '{}'",
                devices[idx].name, devices[0].name
            );
            for (path, ref_bytes) in reference {
                let cur_bytes = snapshot.get(path).expect("present path");
                assert_eq!(
                    Revision::from_bytes(cur_bytes),
                    Revision::from_bytes(ref_bytes),
                    "revision hash mismatch on '{path}' between '{}' and '{}'",
                    devices[idx].name,
                    devices[0].name
                );
                assert_eq!(
                    cur_bytes, ref_bytes,
                    "byte content mismatch on '{path}' between '{}' and '{}'",
                    devices[idx].name, devices[0].name
                );
            }
        }
    }

    /// Custom line-union `SyncHandler` for `.tdf` plugin files verifying non-`.nom` plugin sync.
    struct SortedLineUnionTdfHandler;

    impl SyncHandler for SortedLineUnionTdfHandler {
        fn id(&self) -> &'static str {
            "plugin:tdf-union"
        }

        fn reconcile(&self, input: ReconcileInput<'_>) -> Result<ReconcileResult, SyncError> {
            let mut merged_lines = BTreeSet::new();
            for payload in [input.local, input.remote] {
                let text =
                    std::str::from_utf8(payload).map_err(|_| SyncError::InvalidParameter {
                        detail: "invalid utf-8 in tdf".to_owned(),
                    })?;
                for line in text.lines().map(str::trim).filter(|l| !l.is_empty()) {
                    merged_lines.insert(line.to_owned());
                }
            }
            let mut merged = merged_lines.into_iter().collect::<Vec<_>>().join("\n");
            if !merged.is_empty() {
                merged.push('\n');
            }
            let bytes = merged.into_bytes();
            let acknowledged_meta = AcknowledgedMeta::from_bytes(&bytes);
            Ok(ReconcileResult::Merged {
                acknowledged_meta,
                bytes,
            })
        }
    }

    #[test]
    fn webdav_protocol_propfind_namespaces_mkcol_cas_delete_weak_etags_and_fallbacks() {
        let server = TestWebDavServer::start();
        server.seed_collection("vault-a");
        server.set_auth(Some(ExpectedAuth::Basic {
            password: "correct-horse-battery".to_owned(),
            username: "alice".to_owned(),
        }));

        let wrong_remote = WebDavRemote::new(
            WebDavConfig {
                allow_insecure_local_http: true,
                base_path: "vault-a".to_owned(),
                enabled: true,
                endpoint_url: server.endpoint_url().to_owned(),
                retry_base_delay_ms: 5,
                username: Some("alice".to_owned()),
                ..WebDavConfig::default()
            },
            WebDavAuth::Basic {
                password: SecretString::new("wrong-pass").expect("secret"),
                username: "alice".to_owned(),
            },
        )
        .expect("build wrong_remote");

        // 1. Unauthorized probe returns ok=false + sync_auth_failed without leaking password.
        let bad_probe = wrong_remote.test_connection();
        assert!(!bad_probe.ok);
        assert_eq!(bad_probe.http_status, Some(401));
        assert_eq!(bad_probe.error_code.as_deref(), Some("sync_auth_failed"));
        assert!(!bad_probe.message.contains("wrong-pass"));
        assert!(matches!(
            wrong_remote.list_objects(),
            Err(RemoteError::Unauthorized { .. })
        ));

        // 2. Valid Basic auth probe succeeds and detects DAV capability + base collection.
        let remote = WebDavRemote::new(
            WebDavConfig {
                allow_insecure_local_http: true,
                base_path: "vault-a".to_owned(),
                enabled: true,
                endpoint_url: server.endpoint_url().to_owned(),
                retry_base_delay_ms: 5,
                username: Some("alice".to_owned()),
                ..WebDavConfig::default()
            },
            WebDavAuth::Basic {
                password: SecretString::new("correct-horse-battery").expect("secret"),
                username: "alice".to_owned(),
            },
        )
        .expect("build valid remote");
        let good_probe = remote.test_connection();
        assert!(good_probe.ok, "expected ok probe: {good_probe:?}");
        assert!(good_probe.base_collection_exists);
        assert_eq!(good_probe.dav_header.as_deref(), Some("1, 2"));

        // 3. Bearer auth verification works equally cleanly.
        server.set_auth(Some(ExpectedAuth::Bearer {
            token: "bearer-secret-999".to_owned(),
        }));
        let bearer_remote = WebDavRemote::new(
            WebDavConfig {
                allow_insecure_local_http: true,
                base_path: "vault-a".to_owned(),
                enabled: true,
                endpoint_url: server.endpoint_url().to_owned(),
                retry_base_delay_ms: 5,
                ..WebDavConfig::default()
            },
            WebDavAuth::Bearer {
                token: SecretString::new("bearer-secret-999").expect("secret"),
            },
        )
        .expect("build bearer remote");
        assert!(bearer_remote.test_connection().ok);

        // Restore Basic auth for the rest of the protocol test.
        server.set_auth(Some(ExpectedAuth::Basic {
            password: "correct-horse-battery".to_owned(),
            username: "alice".to_owned(),
        }));

        // 4. PUT to deeply nested path triggers 409 -> recursive MKCOL -> retry PUT succeeds.
        let _ = server.take_request_log();
        let created_meta = remote
            .put_object(
                "projects/2026/q4/plan.nom",
                b"payload-v1",
                PutCondition::IfNoneMatch,
            )
            .expect("nested PUT with automatic MKCOL");
        let log = server.take_request_log();
        assert!(
            log.iter()
                .any(|req| req.method == "PUT" && req.status == 409),
            "expected initial 409 Conflict before MKCOL"
        );
        assert!(
            log.iter().filter(|req| req.method == "MKCOL").count() >= 3,
            "expected MKCOL for missing parent collections: {log:?}"
        );

        // 5. If-None-Match: * on existing file maps HTTP 412 -> RemoteError::PreconditionFailed.
        assert!(matches!(
            remote.put_object(
                "projects/2026/q4/plan.nom",
                b"duplicate",
                PutCondition::IfNoneMatch
            ),
            Err(RemoteError::PreconditionFailed { .. })
        ));

        // 6. If-Match with matching ETag succeeds; stale ETag maps HTTP 412 -> PreconditionFailed.
        let updated_meta = remote
            .put_object(
                "projects/2026/q4/plan.nom",
                b"payload-v2",
                PutCondition::IfMatch(created_meta.clone()),
            )
            .expect("CAS update with matching ETag");
        assert_ne!(updated_meta, created_meta);
        assert!(matches!(
            remote.put_object(
                "projects/2026/q4/plan.nom",
                b"stale-write",
                PutCondition::IfMatch(created_meta.clone())
            ),
            Err(RemoteError::PreconditionFailed { .. })
        ));

        // 7. Weak ETag canonicalization AND omitted PUT ETag -> HEAD fallback.
        server.set_weak_etags(true);
        server.set_omit_put_etag(true);
        let _ = server.take_request_log();
        let fallback_meta = remote
            .put_object(
                "projects/2026/q4/plan.nom",
                b"payload-v3-weak",
                PutCondition::IfMatch(updated_meta),
            )
            .expect("PUT with weak ETag + HEAD fallback");
        assert!(
            !fallback_meta.as_str().starts_with("W/"),
            "weak prefix must be canonicalized"
        );
        let fallback_log = server.take_request_log();
        assert!(
            fallback_log.iter().any(|req| req.method == "HEAD"),
            "expected HEAD fallback when PUT omits ETag"
        );
        server.set_omit_put_etag(false);

        // 8. GET returns bytes + ETag; missing file returns Ok(None).
        let fetched = remote
            .get_object("projects/2026/q4/plan.nom")
            .expect("GET existing")
            .expect("object present");
        assert_eq!(fetched.bytes, b"payload-v3-weak");
        assert_eq!(fetched.meta.etag, fallback_meta);
        assert!(remote
            .get_object("does/not/exist.nom")
            .expect("GET missing")
            .is_none());

        // 9. PROPFIND across all 3 XML namespace dialects + strict .stratomicon/ exclusion.
        server.seed_object("vault-a/.stratomicon/sync/baseline.json", b"{}".to_vec());
        server.seed_object("vault-a/.hidden-note.nom", b"secret".to_vec());
        server.seed_object("vault-a/notes/hello world.nom", b"space-path".to_vec());

        for mode in [
            XmlNamespaceMode::ApacheUpperD,
            XmlNamespaceMode::NextcloudLowerD,
            XmlNamespaceMode::DefaultNamespace,
        ] {
            server.set_xml_namespace_mode(mode);
            let listed = remote.list_objects().expect("PROPFIND list");
            let paths: Vec<&str> = listed.iter().map(|m| m.path.as_str()).collect();
            assert_eq!(
                paths,
                vec!["notes/hello world.nom", "projects/2026/q4/plan.nom"],
                "PROPFIND mismatch in XML mode {mode:?}"
            );
        }

        // 10. Malicious PROPFIND href escaping base_path is strictly rejected.
        server.inject_fault(InjectedFault::RawPropfindXml {
            xml_body: concat!(
                "<?xml version=\"1.0\"?>",
                "<D:multistatus xmlns:D=\"DAV:\">",
                "<D:response>",
                "<D:href>/dav/vault-a/../other-vault/stolen.nom</D:href>",
                "<D:propstat><D:prop><D:getetag>\"e1\"</D:getetag></D:prop>",
                "<D:status>HTTP/1.1 200 OK</D:status></D:propstat>",
                "</D:response>",
                "</D:multistatus>"
            )
            .to_owned(),
        });
        assert!(matches!(
            remote.list_objects(),
            Err(RemoteError::InvalidPath { .. })
        ));

        // 11. Client-side path traversal / metadata path rejection before any network call
        //     (while allowlisted `.stratomicon/settings.nom` and
        //      `.stratomicon/settings/plugins/<id>.nom` are accepted by WebDAV transport).
        for bad_path in [
            "../escape.nom",
            "notes/../secret.nom",
            ".stratomicon/config.nom",
            ".stratomicon/index.sqlite3",
            ".stratomicon/sync/baseline.json",
            ".stratomicon/plugins/ext/plugin.nom",
            ".stratomicon/settings/plugins/core.nom",
            "a\0b.nom",
        ] {
            assert!(matches!(
                remote.get_object(bad_path),
                Err(RemoteError::InvalidPath { .. })
            ));
            assert!(matches!(
                remote.put_object(bad_path, b"x", PutCondition::IfNoneMatch),
                Err(RemoteError::InvalidPath { .. })
            ));
        }
        assert_eq!(
            remote
                .head_object(SHARED_VAULT_SETTINGS_REMOTE_PATH)
                .expect("HEAD on allowlisted .stratomicon/settings.nom must succeed when absent"),
            None
        );
        let docs_remote_path = shared_plugin_settings_remote_path("app-docs");
        assert_eq!(
            remote
                .head_object(&docs_remote_path)
                .expect("HEAD on allowlisted plugin settings must succeed when absent"),
            None
        );

        // 12. DELETE with stale ETag -> 412 PreconditionFailed; matching ETag deletes; 404 is idempotent.
        assert!(matches!(
            remote.delete_object("projects/2026/q4/plan.nom", &created_meta),
            Err(RemoteError::PreconditionFailed { .. })
        ));
        remote
            .delete_object("projects/2026/q4/plan.nom", &fallback_meta)
            .expect("DELETE with matching ETag");
        remote
            .delete_object("projects/2026/q4/plan.nom", &fallback_meta)
            .expect("idempotent DELETE on 404");
        assert!(server
            .get_object("vault-a/projects/2026/q4/plan.nom")
            .is_none());
    }

    #[test]
    fn webdav_security_tls_enforcement_config_secret_rejection_and_redaction() {
        let temp = TempDir::new("security");
        let vault_dir = temp.path().join("vault");
        let settings_path = temp.path().join(LOCAL_SETTINGS_FILE_NAME);
        let log_dir = temp.path().join("logs");
        fs::create_dir_all(&vault_dir).expect("vault dir");
        fs::create_dir_all(&log_dir).expect("log dir");

        let server = TestWebDavServer::start();
        server.seed_collection("secure-vault");
        server.set_auth(Some(ExpectedAuth::Basic {
            password: "different-server-secret".to_owned(),
            username: "alice".to_owned(),
        }));

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        core.configure_settings_path(&settings_path)
            .expect("settings path");
        core.configure_log_directory(&log_dir);
        let logging_scope = SettingsScope::global("logging").expect("logging scope");
        let _ = core
            .settings_set(
                &logging_scope,
                "enabled",
                SettingsValue::Bool(true),
                SettingsWriteOptions::new(SettingsBucket::Device),
            )
            .expect("enable logs");
        let _ = core
            .settings_set(
                &logging_scope,
                "level",
                SettingsValue::String("debug".to_owned()),
                SettingsWriteOptions::new(SettingsBucket::Device),
            )
            .expect("debug level");
        let _ = core
            .open_vault(&vault_dir.to_string_lossy(), false)
            .expect("open vault");

        // 1. Secret keys in `global:sync` are rejected across device, vault_local, and vault_shared.
        let sync_scope = SettingsScope::global("sync").expect("sync scope");
        for forbidden_key in [
            "password",
            "webdav_password",
            "token",
            "webdav_token",
            "secret",
            "authorization",
            "api_key",
        ] {
            for bucket in [
                SettingsBucket::Device,
                SettingsBucket::VaultLocal,
                SettingsBucket::VaultShared,
            ] {
                let err = core
                    .settings_set(
                        &sync_scope,
                        forbidden_key,
                        SettingsValue::String("leaked".to_owned()),
                        SettingsWriteOptions::new(bucket),
                    )
                    .expect_err("secret key must be rejected");
                assert_eq!(err.code(), "config_invalid_key");
            }
        }

        // 2. TLS enforcement rejects public http:// unconditionally, local http:// without opt-in, and userinfo.
        for (url, allow_local) in [
            ("http://example.com/dav", false),
            ("http://example.com/dav", true),
            (server.endpoint_url(), false),
            ("https://alice:topsecret@example.com/dav", false),
        ] {
            let err = core
                .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                    allow_insecure_local_http: allow_local,
                    base_path: "secure-vault".to_owned(),
                    bearer_token: None,
                    clear_credentials: false,
                    enabled: true,
                    password: Some("SuperSecretPass!99".to_owned()),
                    sync_interval_seconds: 300,
                    sync_mode: WebDavSyncMode::Manual,
                    url: url.to_owned(),
                    username: "alice".to_owned(),
                })
                .expect_err("TLS/userinfo violation must fail");
            assert_eq!(err.code(), "sync_config_invalid");
        }

        // 3. Valid local opt-in configuration stores non-secret config in vault_local and NEVER persists secrets.
        let secret_pass = "UltraSecretPass!42XYZ";
        let cfg_snapshot = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: true,
                base_path: "secure-vault".to_owned(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: Some(secret_pass.to_owned()),
                sync_interval_seconds: 120,
                sync_mode: WebDavSyncMode::Interval,
                url: server.endpoint_url().to_owned(),
                username: "alice".to_owned(),
            })
            .expect("configure local webdav");
        assert!(cfg_snapshot.configured);
        assert!(cfg_snapshot.enabled);
        assert!(cfg_snapshot.has_credentials);
        assert_eq!(cfg_snapshot.sync_interval_seconds, 120);
        assert_eq!(cfg_snapshot.sync_mode, WebDavSyncMode::Interval);

        // Verify password never appears in ANY settings file on disk.
        let all_config_files = collect_all_files_under(temp.path());
        for (path, content) in &all_config_files {
            assert!(
                !content.contains(secret_pass),
                "secret password leaked into on-disk file: {path}"
            );
        }

        // 4. Triggering sync against wrong credentials emits SyncFailed & logs, with ZERO secret leakage.
        let captured_events = Arc::new(Mutex::new(Vec::<CoreEvent>::new()));
        let captured_clone = Arc::clone(&captured_events);
        let _sub = core
            .subscribe_events(Arc::new(move |envelope| {
                if let Ok(mut guard) = captured_clone.lock() {
                    guard.push(envelope.event.clone());
                }
            }))
            .expect("subscribe events");

        let sync_err = core.trigger_sync().expect_err("expected auth failure");
        assert_eq!(sync_err.code(), "sync_auth_failed");
        assert!(!sync_err.to_string().contains(secret_pass));

        let status = core.get_sync_status().expect("get sync status");
        assert!(!status.sync_in_progress);
        assert!(status.last_error.is_some());
        assert!(
            !status
                .last_error
                .as_deref()
                .unwrap_or_default()
                .contains(secret_pass),
            "last_error leaked secret"
        );

        let events = captured_events.lock().expect("lock events");
        assert!(events
            .iter()
            .any(|event| matches!(event, CoreEvent::SyncStarted { .. })));
        let failed_event = events
            .iter()
            .find_map(|event| match event {
                CoreEvent::SyncFailed {
                    error_code,
                    message,
                } => Some((error_code.clone(), message.clone())),
                _ => None,
            })
            .expect("SyncFailed event must be emitted");
        assert_eq!(failed_event.0, "sync_auth_failed");
        assert!(!failed_event.1.contains(secret_pass));
        assert!(!failed_event.1.contains("Basic "));
        drop(events);

        let logs = core.get_log_snapshot();
        for entry in &logs.lines {
            assert!(
                !entry.text.contains(secret_pass),
                "secret leaked into LogStore line: {}",
                entry.text
            );
        }

        // 5. Connection test with transient Bearer override redacts secrets too.
        let probe = core
            .test_webdav_connection(&TestWebDavConnectionRequest {
                bearer_token: Some("TransientBearerToken!777".to_owned()),
                ..TestWebDavConnectionRequest::default()
            })
            .expect("test connection");
        assert!(!probe.ok);
        assert!(!probe.message.contains("TransientBearerToken!777"));
        for entry in &core.get_log_snapshot().lines {
            assert!(
                !entry.text.contains("TransientBearerToken!777"),
                "transient bearer token leaked into LogStore line: {}",
                entry.text
            );
        }
    }

    fn collect_all_files_under(root: &Path) -> Vec<(String, String)> {
        let mut results = Vec::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                } else if path.is_file() {
                    if let Ok(text) = fs::read_to_string(&path) {
                        results.push((path.display().to_string(), text));
                    }
                }
            }
        }
        results
    }

    #[test]
    fn webdav_three_device_e2e_disjoint_merge_412_cas_retry_conflict_resolution_binary_and_plugin()
    {
        let temp = TempDir::new("three-device-e2e");
        let server = TestWebDavServer::start();
        server.seed_collection("team-vault");

        let t0 = utc("2026-08-01T10:00:00Z");
        let mut dev_a = WebDavDevice::new(
            temp.path(),
            "vault-a",
            server.endpoint_url(),
            "team-vault",
            WebDavAuth::None,
            t0,
            SyncEngineConfig::default(),
        );
        let mut dev_b = WebDavDevice::new(
            temp.path(),
            "vault-b",
            server.endpoint_url(),
            "team-vault",
            WebDavAuth::None,
            t0,
            SyncEngineConfig::default(),
        );
        let mut dev_c = WebDavDevice::new(
            temp.path(),
            "vault-c",
            server.endpoint_url(),
            "team-vault",
            WebDavAuth::None,
            t0,
            SyncEngineConfig::default(),
        );

        // Register custom plugin SyncHandler for `.tdf` on all 3 devices.
        let tdf_handler = Arc::new(SortedLineUnionTdfHandler);
        dev_a
            .engine
            .register_extension_handler("tdf", tdf_handler.clone());
        dev_b
            .engine
            .register_extension_handler("tdf", tdf_handler.clone());
        dev_c.engine.register_extension_handler("tdf", tdf_handler);

        // 1. Seed document, binary PDF, and custom `.tdf` file on A -> sync to B & C.
        let created = dev_a
            .core
            .create_entity(&doc_create_request(
                "Notes/Roadmap.nom",
                vec![
                    text_block("blk1", "Alpha base", t0),
                    text_block("blk2", "Beta base", t0),
                ],
            ))
            .expect("create Roadmap.nom");
        let entity_id = created.file.entity.id.clone();

        let pdf_bytes = b"%PDF-1.7\n\x00\xff\xfeBinary-Report-V1\n%%EOF".to_vec();
        fs::write(dev_a.vault_dir.join("report.pdf"), &pdf_bytes).expect("write pdf");
        let _ = dev_a
            .core
            .reconcile_external_file_change("report.pdf", MutationSource::FileWatcher)
            .expect("reconcile pdf");

        fs::write(dev_a.vault_dir.join("board.tdf"), b"task-1\ntask-2\n").expect("write tdf");
        let _ = dev_a
            .core
            .reconcile_external_file_change("board.tdf", MutationSource::FileWatcher)
            .expect("reconcile tdf");

        assert!(dev_a.sync().expect("sync A").pushed.len() >= 3);
        assert!(dev_b.sync().expect("sync B").pulled.len() >= 3);
        assert!(dev_c.sync().expect("sync C").pulled.len() >= 3);
        for dev in [&dev_a, &dev_b, &dev_c] {
            let files = assert_device_healthy_and_clean(dev);
            assert_eq!(files.get("report.pdf"), Some(&pdf_bytes));
            assert_eq!(files.get("board.tdf"), Some(&b"task-1\ntask-2\n".to_vec()));
        }

        // 2. Disjoint block edits on A (`blk1`) and B (`blk2`) + concurrent `.tdf` additions!
        let _ = dev_a.clock.advance_seconds(30);
        let _ = dev_b.clock.advance_seconds(45);
        let detail_a = dev_a.core.get_entity(&entity_id).expect("get A");
        let _ = dev_a
            .core
            .update_block(&UpdateBlockRequest {
                block_id: "blk1".to_owned(),
                change_group_id: None,
                changes: body_patch("Alpha from A"),
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: detail_a.revision,
            })
            .expect("update blk1 on A");
        fs::write(
            dev_a.vault_dir.join("board.tdf"),
            b"task-1\ntask-2\ntask-from-a\n",
        )
        .expect("update tdf A");
        let _ = dev_a
            .core
            .reconcile_external_file_change("board.tdf", MutationSource::FileWatcher)
            .expect("reconcile tdf A");

        let detail_b = dev_b.core.get_entity(&entity_id).expect("get B");
        let _ = dev_b
            .core
            .update_block(&UpdateBlockRequest {
                block_id: "blk2".to_owned(),
                change_group_id: None,
                changes: body_patch("Beta from B"),
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: detail_b.revision,
            })
            .expect("update blk2 on B");
        fs::write(
            dev_b.vault_dir.join("board.tdf"),
            b"task-1\ntask-2\ntask-from-b\n",
        )
        .expect("update tdf B");
        let _ = dev_b
            .core
            .reconcile_external_file_change("board.tdf", MutationSource::FileWatcher)
            .expect("reconcile tdf B");

        // Sync A pushes its edits, then B merges disjoint blocks + `.tdf` union cleanly.
        let _ = dev_a.sync().expect("sync A disjoint");
        let summary_b = dev_b.sync().expect("sync B disjoint merge");
        assert_eq!(summary_b.conflicts, Vec::new());
        assert!(summary_b.merged.contains(&"Notes/Roadmap.nom".to_owned()));
        assert!(summary_b.merged.contains(&"board.tdf".to_owned()));
        let _ = dev_a.sync().expect("sync A pull merged");
        let _ = dev_c.sync().expect("sync C pull merged");

        let expected_tdf = b"task-1\ntask-2\ntask-from-a\ntask-from-b\n".to_vec();
        for dev in [&dev_a, &dev_b, &dev_c] {
            let doc = dev.core.get_entity(&entity_id).expect("get merged entity");
            let raw = doc.raw_nom;
            assert!(raw.contains("Alpha from A"));
            assert!(raw.contains("Beta from B"));
            assert_eq!(
                fs::read(dev.vault_dir.join("board.tdf")).expect("read tdf"),
                expected_tdf
            );
        }

        // 3. REAL HTTP 412 CAS RACE: Device A prepares an update on `blk1`, while right before A's
        // PUT hits the server, another device (C) wins the write on `blk2` -> HTTP 412 -> SyncEngine
        // automatically re-fetches remote, merges with NomSyncHandler, retries CAS PUT, and succeeds!
        let _ = dev_a.clock.advance_seconds(60);
        let _ = dev_c.clock.advance_seconds(65);

        let detail_c = dev_c.core.get_entity(&entity_id).expect("get C");
        let _ = dev_c
            .core
            .update_block(&UpdateBlockRequest {
                block_id: "blk2".to_owned(),
                change_group_id: None,
                changes: body_patch("Beta raced from C"),
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: detail_c.revision,
            })
            .expect("update blk2 on C");
        let raced_remote_bytes = dev_c
            .core
            .get_entity(&entity_id)
            .expect("get updated C")
            .raw_nom
            .into_bytes();

        let race_before_a = dev_a.core.get_entity(&entity_id).expect("get A2");
        let _ = dev_a
            .core
            .update_block(&UpdateBlockRequest {
                block_id: "blk1".to_owned(),
                change_group_id: None,
                changes: body_patch("Alpha 412-retried from A"),
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: race_before_a.revision,
            })
            .expect("update blk1 on A2");

        let _ = server.take_request_log();
        server.inject_fault(InjectedFault::MutateBeforePut {
            new_bytes: raced_remote_bytes,
            target_path: "team-vault/Notes/Roadmap.nom".to_owned(),
        });

        let summary_race = dev_a.sync().expect("sync A survives real HTTP 412 race");
        assert_eq!(summary_race.conflicts, Vec::new());
        let race_log = server.take_request_log();
        assert!(
            race_log
                .iter()
                .any(|req| req.method == "PUT" && req.status == 412),
            "expected a genuine HTTP 412 Precondition Failed during CAS race: {race_log:?}"
        );
        let _ = dev_b.sync().expect("sync B after race");
        let _ = dev_c.sync().expect("sync C after race");

        for dev in [&dev_a, &dev_b, &dev_c] {
            let doc = dev.core.get_entity(&entity_id).expect("get post-race");
            assert!(doc.raw_nom.contains("Alpha 412-retried from A"));
            assert!(doc.raw_nom.contains("Beta raced from C"));
        }

        // 4. Real conflict (DeletionConflict on `blk1`) -> persisted -> emits SyncConflictsDetected
        // -> resolved via resolve_sync_conflict(ApplyManualMerge) -> all 3 devices converge 100%!
        let _ = dev_a.clock.advance_seconds(120);
        let _ = dev_b.clock.advance_seconds(125);

        // Device A deletes `blk1` (creates active tombstone).
        let before_delete_a = dev_a.core.get_entity(&entity_id).expect("get A3");
        let _ = dev_a
            .core
            .delete_block(&DeleteBlockRequest {
                block_id: "blk1".to_owned(),
                change_group_id: None,
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: before_delete_a.revision,
            })
            .expect("delete blk1 on A");
        let _ = dev_a.sync().expect("sync A delete");

        // Device B concurrently edits `blk1` while still live locally!
        let before_conflict_b = dev_b.core.get_entity(&entity_id).expect("get B3");
        let _ = dev_b
            .core
            .update_block(&UpdateBlockRequest {
                block_id: "blk1".to_owned(),
                change_group_id: None,
                changes: body_patch("Alpha preserved by B"),
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: before_conflict_b.revision,
            })
            .expect("edit blk1 on B");

        let b_events = Arc::new(Mutex::new(Vec::<CoreEvent>::new()));
        let b_events_clone = Arc::clone(&b_events);
        let _sub_b = dev_b
            .core
            .subscribe_events(Arc::new(move |envelope| {
                if let Ok(mut guard) = b_events_clone.lock() {
                    guard.push(envelope.event.clone());
                }
            }))
            .expect("subscribe B events");

        let conflict_summary = dev_b.sync().expect("sync B produces DeletionConflict");
        assert_eq!(conflict_summary.conflicts.len(), 1);
        let conflict_id = conflict_summary.conflicts[0].conflict_id.clone();

        let observed_b_events = b_events.lock().expect("lock B events").clone();
        assert!(
            observed_b_events.iter().any(|e| matches!(
                e,
                CoreEvent::SyncConflictsDetected {
                    unresolved_count: 1,
                    ..
                }
            )),
            "expected SyncConflictsDetected event: {observed_b_events:?}"
        );
        assert!(
            observed_b_events.iter().any(|e| matches!(
                e,
                CoreEvent::SyncCompleted {
                    conflict_count: 1,
                    ..
                }
            )),
            "expected SyncCompleted event: {observed_b_events:?}"
        );

        // Inspect via get_sync_conflict and resolve via resolve_sync_conflict keeping local blk1.
        let conflict_detail = dev_b
            .core
            .get_sync_conflict(&conflict_id)
            .expect("get_sync_conflict");
        assert_ne!(conflict_detail.block_diffs, Vec::new());
        let mut choices = BTreeMap::new();
        choices.insert("blk1".to_owned(), SyncBlockMergeChoice::Local);
        let resolved = dev_b
            .core
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: Some(choices),
                conflict_id,
                expected_revision: conflict_detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::ApplyManualMerge,
            })
            .expect("resolve_sync_conflict");
        assert_eq!(resolved.remaining_conflict_count, 0);
        assert_eq!(resolved.index_status, IndexHealthStatus::Current);

        // Sync B -> A -> C -> B to propagate resolution to all 3 vaults!
        let _ = dev_b.clock.advance_seconds(30);
        let _ = dev_b.sync().expect("sync B push resolution");
        let _ = dev_a.sync().expect("sync A pull resolution");
        let _ = dev_c.sync().expect("sync C pull resolution");
        let _ = dev_b.sync().expect("sync B confirm");

        assert_all_devices_converged(&[dev_a, dev_b, dev_c]);
    }

    #[test]
    fn webdav_fault_injection_503_429_423_timeout_and_tcp_drop_preserves_vault_integrity() {
        let temp = TempDir::new("faults");
        let server = TestWebDavServer::start();
        server.seed_collection("fault-vault");
        let t0 = utc("2026-09-01T09:00:00Z");

        let mut dev_a = WebDavDevice::new(
            temp.path(),
            "vault-a",
            server.endpoint_url(),
            "fault-vault",
            WebDavAuth::None,
            t0,
            SyncEngineConfig::default(),
        );
        let mut dev_b = WebDavDevice::new(
            temp.path(),
            "vault-b",
            server.endpoint_url(),
            "fault-vault",
            WebDavAuth::None,
            t0,
            SyncEngineConfig::default(),
        );

        let created = dev_a
            .core
            .create_entity(&doc_create_request(
                "FaultNote.nom",
                vec![text_block("blk1", "Initial durable content", t0)],
            ))
            .expect("create FaultNote");
        let entity_id = created.file.entity.id.clone();

        // 1. Transient 503 + 429 (Retry-After: 0) + 423 Locked recover automatically within retries.
        server.inject_fault(InjectedFault::HttpStatus {
            method_filter: Some("PUT".to_owned()),
            path_contains: Some("FaultNote.nom".to_owned()),
            retry_after: None,
            status: 503,
        });
        server.inject_fault(InjectedFault::HttpStatus {
            method_filter: Some("PUT".to_owned()),
            path_contains: Some("FaultNote.nom".to_owned()),
            retry_after: Some("0".to_owned()),
            status: 429,
        });
        server.inject_fault(InjectedFault::HttpStatus {
            method_filter: Some("PUT".to_owned()),
            path_contains: Some("FaultNote.nom".to_owned()),
            retry_after: None,
            status: 423,
        });
        let recovered = dev_a.sync().expect("transient 503/429/423 must recover");
        assert!(recovered.pushed.contains(&"FaultNote.nom".to_owned()));
        let _ = dev_b.sync().expect("sync B initial");

        // 2. Persistent mid-sync 503 (more than max_retries) fails cleanly without local corruption.
        let _ = dev_a.clock.advance_seconds(30);
        let detail = dev_a.core.get_entity(&entity_id).expect("get FaultNote");
        let _ = dev_a
            .core
            .update_block(&UpdateBlockRequest {
                block_id: "blk1".to_owned(),
                change_group_id: None,
                changes: body_patch("Updated before 503 outage"),
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: detail.revision,
            })
            .expect("edit before outage");

        for _ in 0..5 {
            server.inject_fault(InjectedFault::HttpStatus {
                method_filter: Some("PUT".to_owned()),
                path_contains: None,
                retry_after: None,
                status: 503,
            });
        }
        let outage_err = dev_a.sync().expect_err("persistent 503 must return error");
        assert_eq!(outage_err.code(), "sync_remote_unavailable");
        assert_eq!(
            dev_a.core.get_index_health().expect("health").status,
            IndexHealthStatus::Current
        );
        // Drain leftover injected faults and verify local data is intact.
        let _ = assert_device_healthy_and_clean(&dev_a);

        // 3. Abrupt TCP connection drops mid-sync fail cleanly and preserve IndexHealthStatus::Current.
        server.set_offline(true);
        let drop_err = dev_b.sync().expect_err("offline TCP drop must fail");
        assert_eq!(drop_err.code(), "sync_remote_unavailable");
        let _ = assert_device_healthy_and_clean(&dev_b);
        server.set_offline(false);

        // 4. Artificial request timeout exceeds short client timeout cleanly.
        let short_timeout_remote = WebDavRemote::new(
            WebDavConfig {
                allow_insecure_local_http: true,
                base_path: "fault-vault".to_owned(),
                connect_timeout_ms: MIN_WEBDAV_CONNECT_TIMEOUT_MS,
                enabled: true,
                endpoint_url: server.endpoint_url().to_owned(),
                max_retries: 0,
                request_timeout_ms: MIN_WEBDAV_REQUEST_TIMEOUT_MS,
                retry_base_delay_ms: 10,
                ..WebDavConfig::default()
            },
            WebDavAuth::None,
        )
        .expect("short timeout remote");
        server.inject_fault(InjectedFault::DelayMs {
            delay_ms: 350,
            method_filter: Some("PROPFIND".to_owned()),
        });
        let timeout_err = dev_b
            .core
            .trigger_sync_with_remote(&short_timeout_remote, "timeout-test")
            .expect_err("timeout must abort sync");
        assert_eq!(timeout_err.code(), "sync_remote_unavailable");
        let _ = assert_device_healthy_and_clean(&dev_b);

        // 5. Once network stabilizes, next sync heals everything to 100% convergence!
        // Clear any leftover single fault if unconsumed by letting a fresh sync run cleanly.
        let _ = dev_a.sync();
        let _ = dev_a.sync().expect("sync A recover");
        let _ = dev_b.sync().expect("sync B recover");
        let _ = dev_a.sync().expect("sync A confirm");
        assert_all_devices_converged(&[dev_a, dev_b]);
    }

    /// Runs a deterministic seeded 3-device `WebDAV` soak for `cycles` rounds and enforces full
    /// byte-identical convergence, `IndexHealthStatus::Current`, 0 lost blocks, 0 duplicate IDs,
    /// 0 orphan `.tmp` files, and 0 unresolved conflicts.
    fn run_seeded_webdav_multi_device_soak(seed: u64, cycles: usize) -> SoakStats {
        let started = Instant::now();
        let temp = TempDir::new(&format!("soak-{seed}-{cycles}"));
        let server = TestWebDavServer::start();
        server.seed_collection("soak-vault");

        let base_time = utc("2026-10-01T00:00:00Z");
        let mut devices = vec![
            WebDavDevice::new(
                temp.path(),
                "device-a",
                server.endpoint_url(),
                "soak-vault",
                WebDavAuth::None,
                base_time,
                SyncEngineConfig::default(),
            ),
            WebDavDevice::new(
                temp.path(),
                "device-b",
                server.endpoint_url(),
                "soak-vault",
                WebDavAuth::None,
                base_time,
                SyncEngineConfig::default(),
            ),
            WebDavDevice::new(
                temp.path(),
                "device-c",
                server.endpoint_url(),
                "soak-vault",
                WebDavAuth::None,
                base_time,
                SyncEngineConfig::default(),
            ),
        ];

        // Apply distinct realistic clock skews across the 3 devices (-45s, 0s, +75s).
        devices[0].clock.set_skew(-45);
        devices[1].clock.set_skew(0);
        devices[2].clock.set_skew(75);

        let mut rng = SeededRng::new(seed);
        let mut stats = SoakStats::default();
        let mut doc_counter: usize = 0;

        // Seed 3 initial documents + 1 binary asset on device A and synchronize all 3 devices.
        for index in 0..3 {
            doc_counter += 1;
            let _ = devices[0]
                .core
                .create_entity(&doc_create_request(
                    &format!("Notes/Doc_{index:03}.nom"),
                    vec![
                        text_block("blk1", &format!("Seed doc {index} block 1"), base_time),
                        text_block("blk2", &format!("Seed doc {index} block 2"), base_time),
                    ],
                ))
                .expect("seed soak doc");
        }
        fs::write(
            devices[0].vault_dir.join("Assets_000.pdf"),
            b"%PDF-1.7\nSeedBinary0\n%%EOF",
        )
        .expect("seed binary");
        let _ = devices[0]
            .core
            .reconcile_external_file_change("Assets_000.pdf", MutationSource::FileWatcher)
            .expect("reconcile seed binary");
        for dev in &mut devices {
            let _ = dev.sync().expect("initial soak sync");
        }

        for cycle in 0..cycles {
            // Advance all device clocks by 10..40 seconds each cycle.
            let step_secs = i64::try_from(10 + (rng.next_u64() % 30)).unwrap_or(15);
            for dev in &devices {
                let _ = dev.clock.advance_seconds(step_secs);
            }

            // Pick a device and perform 1-2 mixed local mutations.
            let actor = rng.next_usize(devices.len());
            let action = rng.next_usize(10);
            apply_soak_mutation(
                &mut devices[actor],
                action,
                cycle,
                &mut doc_counter,
                &mut rng,
                &mut stats,
            );

            // Periodically inject offline waves (skip one device for 3 cycles) or transient faults.
            let offline_device = if (cycle / 12) % 4 == 2 {
                Some(cycle % 3)
            } else {
                None
            };

            if cycle > 0 && cycle.is_multiple_of(19) {
                // Inject transient 503 or 429 fault that retries and recovers.
                server.inject_fault(InjectedFault::HttpStatus {
                    method_filter: Some("PUT".to_owned()),
                    path_contains: None,
                    retry_after: Some("0".to_owned()),
                    status: if cycle.is_multiple_of(38) { 429 } else { 503 },
                });
                stats.injected_faults += 1;
            } else if cycle > 0 && cycle.is_multiple_of(29) {
                // Inject one abrupt TCP connection drop (auto-retried by WebDavRemote!).
                server.drop_next_tcp_connections(1);
                stats.injected_faults += 1;
            }

            // Sync active devices in pseudo-random order.
            let sync_device = if cycle.is_multiple_of(2) {
                actor
            } else {
                rng.next_usize(devices.len())
            };
            if offline_device == Some(sync_device) {
                continue;
            }

            match devices[sync_device].sync() {
                Ok(summary) => {
                    stats.successful_syncs += 1;
                    stats.conflicts_detected += summary.conflicts.len();
                    if !summary.conflicts.is_empty() {
                        resolve_all_device_conflicts(
                            &mut devices[sync_device],
                            &mut rng,
                            &mut stats,
                        );
                    }
                }
                Err(_) => {
                    stats.transient_sync_errors += 1;
                }
            }

            // Every 15 cycles, resolve any lingering conflicts across all online devices.
            if cycle % 15 == 14 {
                for (idx, dev) in devices.iter_mut().enumerate() {
                    if offline_device == Some(idx) {
                        continue;
                    }
                    if let Ok(summary) = dev.sync() {
                        stats.successful_syncs += 1;
                        stats.conflicts_detected += summary.conflicts.len();
                    }
                    resolve_all_device_conflicts(dev, &mut rng, &mut stats);
                }
            }
        }

        // Final convergence passes: every device comes back online, resolves any remaining
        // conflicts, and synchronizes until quiescent and 100% byte-identical.
        server.set_offline(false);
        for pass in 0..4 {
            for dev in &mut devices {
                let _ = dev.clock.advance_seconds(15);
                let summary = dev.sync().expect("final convergence sync must succeed");
                stats.successful_syncs += 1;
                stats.conflicts_detected += summary.conflicts.len();
                if !summary.conflicts.is_empty() || pass < 2 {
                    resolve_all_device_conflicts(dev, &mut rng, &mut stats);
                }
            }
        }

        // Assert strict end-state invariants across all 3 devices!
        assert_all_devices_converged(&devices);
        stats.cycles = cycles;
        stats.elapsed = started.elapsed();
        stats.final_file_count =
            collect_visible_vault_files_and_check_no_tmp(&devices[0].vault_dir).len();
        stats
    }

    #[derive(Debug, Default)]
    struct SoakStats {
        conflicts_detected: usize,
        conflicts_resolved: usize,
        cycles: usize,
        elapsed: Duration,
        final_file_count: usize,
        injected_faults: usize,
        mutations_applied: usize,
        successful_syncs: usize,
        transient_sync_errors: usize,
    }

    fn apply_soak_mutation(
        device: &mut WebDavDevice,
        action: usize,
        cycle: usize,
        doc_counter: &mut usize,
        rng: &mut SeededRng,
        stats: &mut SoakStats,
    ) {
        let entities = device
            .core
            .list_entities(&EntityFilter::default())
            .unwrap_or_default();
        let now = device.core.now_utc();

        match action {
            // Create a new `.nom` document (keep vault compact at <= 18 docs).
            0 if entities.len() < 18 => {
                *doc_counter += 1;
                let folder = if (*doc_counter).is_multiple_of(2) {
                    "Notes"
                } else {
                    "Projects/Active"
                };
                let path = format!("{folder}/Soak_{:04}.nom", *doc_counter);
                if device
                    .core
                    .create_entity(&doc_create_request(
                        &path,
                        vec![
                            text_block(
                                "blk1",
                                &format!("Created c{cycle} on {}", device.name),
                                now,
                            ),
                            text_block("blk2", &format!("Second block c{cycle}"), now),
                        ],
                    ))
                    .is_ok()
                {
                    stats.mutations_applied += 1;
                }
            }
            // Update an existing block's body text.
            1..=4 if !entities.is_empty() => {
                let target = &entities[rng.next_usize(entities.len())];
                if let Ok(detail) = device.core.get_entity(&target.id) {
                    if !detail.file.entity.blocks.is_empty() {
                        let block = &detail.file.entity.blocks
                            [rng.next_usize(detail.file.entity.blocks.len())];
                        if device
                            .core
                            .update_block(&UpdateBlockRequest {
                                block_id: block.id.clone(),
                                change_group_id: None,
                                changes: body_patch(&format!(
                                    "Edit c{cycle} by {} on {}",
                                    device.name, block.id
                                )),
                                dry_run: false,
                                entity_id: detail.file.entity.id,
                                expected_revision: detail.revision,
                            })
                            .is_ok()
                        {
                            stats.mutations_applied += 1;
                        }
                    }
                }
            }
            // Append a new Top-Level Block.
            5 if !entities.is_empty() => {
                let target = &entities[rng.next_usize(entities.len())];
                if let Ok(detail) = device.core.get_entity(&target.id) {
                    if detail.file.entity.blocks.len() < 8
                        && device
                            .core
                            .append_block(&AppendBlockRequest {
                                block: NewBlockInput {
                                    attributes: BTreeMap::new(),
                                    children: vec![BlockMember::Field(quoted_field(
                                        "body",
                                        &format!("Appended c{cycle} by {}", device.name),
                                    ))],
                                    directive: "text".to_owned(),
                                    id: None,
                                },
                                change_group_id: None,
                                dry_run: false,
                                entity_id: detail.file.entity.id,
                                expected_revision: detail.revision,
                            })
                            .is_ok()
                    {
                        stats.mutations_applied += 1;
                    }
                }
            }
            // Delete one block (when at least 2 blocks exist so documents stay rich).
            6 if !entities.is_empty() => {
                let target = &entities[rng.next_usize(entities.len())];
                if let Ok(detail) = device.core.get_entity(&target.id) {
                    if detail.file.entity.blocks.len() > 2 {
                        let block = &detail.file.entity.blocks
                            [rng.next_usize(detail.file.entity.blocks.len())];
                        if device
                            .core
                            .delete_block(&DeleteBlockRequest {
                                block_id: block.id.clone(),
                                change_group_id: None,
                                dry_run: false,
                                entity_id: detail.file.entity.id,
                                expected_revision: detail.revision,
                            })
                            .is_ok()
                        {
                            stats.mutations_applied += 1;
                        }
                    }
                }
            }
            // Move / rename an existing `.nom` entity.
            7 if !entities.is_empty() => {
                let target = &entities[rng.next_usize(entities.len())];
                if let Ok(detail) = device.core.get_entity(&target.id) {
                    let dest_folder = if cycle.is_multiple_of(2) {
                        "Archive"
                    } else {
                        "Notes"
                    };
                    let new_path = format!("{dest_folder}/Moved_{}_{cycle}.nom", target.id);
                    if device
                        .core
                        .move_entity(&target.id, &new_path, Some(&detail.revision))
                        .is_ok()
                    {
                        stats.mutations_applied += 1;
                    }
                }
            }
            // Update or create a binary `.pdf` file.
            8 => {
                let pdf_name = format!("Assets_{:03}.pdf", cycle % 3);
                let payload =
                    format!("%PDF-1.7\nCycle-{cycle}-Device-{}\n%%EOF", device.name).into_bytes();
                let full_path = device.vault_dir.join(&pdf_name);
                if fs::write(&full_path, &payload).is_ok()
                    && device
                        .core
                        .reconcile_external_file_change(&pdf_name, MutationSource::FileWatcher)
                        .is_ok()
                {
                    stats.mutations_applied += 1;
                }
            }
            // Delete an older `.nom` entity when more than 6 exist.
            _ if entities.len() > 6 => {
                let target = &entities[rng.next_usize(entities.len())];
                if let Ok(detail) = device.core.get_entity(&target.id) {
                    if device
                        .core
                        .delete_entity(&target.id, Some(&detail.revision))
                        .is_ok()
                    {
                        stats.mutations_applied += 1;
                    }
                }
            }
            _ => {}
        }
    }

    fn resolve_all_device_conflicts(
        device: &mut WebDavDevice,
        rng: &mut SeededRng,
        stats: &mut SoakStats,
    ) {
        let Ok(conflicts) = device.core.list_sync_conflicts() else {
            return;
        };
        for report in conflicts {
            let Ok(detail) = device.core.get_sync_conflict(&report.conflict_id) else {
                continue;
            };
            let preferred_order = if rng.next_usize(2) == 0 {
                [
                    SyncConflictResolutionStrategy::KeepRemote,
                    SyncConflictResolutionStrategy::KeepLocal,
                    SyncConflictResolutionStrategy::KeepBoth,
                ]
            } else {
                [
                    SyncConflictResolutionStrategy::KeepLocal,
                    SyncConflictResolutionStrategy::KeepRemote,
                    SyncConflictResolutionStrategy::KeepBoth,
                ]
            };
            let Some(strategy) = preferred_order
                .into_iter()
                .find(|candidate| detail.allowed_strategies.contains(candidate))
            else {
                continue;
            };
            let _ = device.clock.advance_seconds(5);
            if device
                .core
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: report.conflict_id,
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy,
                })
                .is_ok()
            {
                stats.conflicts_resolved += 1;
            }
        }
    }

    #[test]
    fn webdav_base_path_404_allows_initial_empty_baseline_but_aborts_without_wiping_tracked_vault()
    {
        let server = TestWebDavServer::start();
        let temp = TempDir::new("base-path-404");
        let start_time = utc("2026-07-01T10:00:00Z");

        // 1. Fresh non-empty base_path that does not yet exist on server (PROPFIND -> 404)
        //    must succeed on initial sync when local baseline is empty, auto-creating collection.
        let mut device = WebDavDevice::new(
            temp.path(),
            "vault-fresh",
            server.endpoint_url(),
            "fresh-subfolder",
            WebDavAuth::None,
            start_time,
            SyncEngineConfig::default(),
        );
        let created = device
            .core
            .create_entity(&doc_create_request(
                "KeepMe.nom",
                vec![text_block(
                    "k1",
                    "Must survive missing remote folder",
                    start_time,
                )],
            ))
            .expect("create KeepMe.nom");
        let first_summary = device.sync().expect("initial sync on fresh base_path");
        assert_eq!(first_summary.pushed, vec!["KeepMe.nom".to_owned()]);
        assert_eq!(
            device
                .core
                .get_sync_status()
                .expect("status")
                .baseline_entry_count,
            1
        );

        // 2. Once baseline is populated, HTTP 404 on base_path MUST abort sync and preserve local files.
        //    Queue 404 for both Phase 0's `.stratomicon/settings/plugins/` PROPFIND and Phase 1's root PROPFIND.
        for _ in 0..2 {
            server.inject_fault(InjectedFault::HttpStatus {
                method_filter: Some("PROPFIND".to_owned()),
                path_contains: Some("fresh-subfolder".to_owned()),
                retry_after: None,
                status: 404,
            });
        }
        let err = device
            .sync()
            .expect_err("missing base_path on populated baseline must abort sync");
        assert!(
            matches!(err, CoreError::SyncRemoteUnavailable { .. }),
            "expected SyncRemoteUnavailable on missing base_path, got: {err:?}"
        );
        let surviving = device
            .core
            .get_entity(&created.file.entity.id)
            .expect("KeepMe.nom MUST NOT be wiped when remote base_path returns 404");
        assert_eq!(surviving.relative_path, "KeepMe.nom");

        // 3. Empty base_path ("/") returning HTTP 404 must ALWAYS fail even with an empty baseline.
        let mut root_device = WebDavDevice::new(
            temp.path(),
            "vault-root-404",
            server.endpoint_url(),
            "",
            WebDavAuth::None,
            utc("2026-07-01T10:05:00Z"),
            SyncEngineConfig::default(),
        );
        for _ in 0..2 {
            server.inject_fault(InjectedFault::HttpStatus {
                method_filter: Some("PROPFIND".to_owned()),
                path_contains: None,
                retry_after: None,
                status: 404,
            });
        }
        let root_err = root_device
            .sync()
            .expect_err("404 on root WebDAV endpoint must always fail");
        assert!(
            matches!(root_err, CoreError::SyncRemoteUnavailable { .. }),
            "expected SyncRemoteUnavailable on root 404, got: {root_err:?}"
        );
    }

    #[test]
    fn webdav_mid_cycle_failure_persists_partial_baseline_and_conflicts() {
        let server = TestWebDavServer::start();
        server.seed_collection("partial-vault");
        let temp = TempDir::new("partial-persist");
        let start_time = utc("2026-07-02T10:00:00Z");

        let mut device = WebDavDevice::new(
            temp.path(),
            "vault-partial",
            server.endpoint_url(),
            "partial-vault",
            WebDavAuth::None,
            start_time,
            SyncEngineConfig::default(),
        );
        let _ = device
            .core
            .create_entity(&doc_create_request(
                "A_First.nom",
                vec![text_block("a1", "First doc pushes cleanly", start_time)],
            ))
            .expect("create A_First.nom");
        let _ = device
            .core
            .create_entity(&doc_create_request(
                "C_Third.nom",
                vec![text_block("c1", "Third doc fails mid-cycle", start_time)],
            ))
            .expect("create C_Third.nom");
        // Seed a corrupt remote B_Second.nom so B records a conflict before C fails.
        server.seed_object(
            "partial-vault/B_Second.nom",
            b"NOT VALID NOM SYNTAX {{{".to_vec(),
        );

        // Inject a fatal non-retried HTTP 500 on PUT for C_Third.nom.
        server.inject_fault(InjectedFault::HttpStatus {
            method_filter: Some("PUT".to_owned()),
            path_contains: Some("C_Third.nom".to_owned()),
            retry_after: None,
            status: 500,
        });

        let err = device
            .sync()
            .expect_err("expected mid-cycle HTTP 500 failure on C_Third.nom");
        assert!(
            matches!(err, CoreError::SyncRemoteUnavailable { .. }),
            "expected SyncRemoteUnavailable, got: {err:?}"
        );

        // Partial progress MUST be durably persisted: A_First.nom in baseline AND B_Second.nom conflict!
        let status = device.core.get_sync_status().expect("sync status");
        assert_eq!(
            status.baseline_entry_count, 1,
            "A_First.nom baseline entry must persist despite mid-cycle failure on C_Third.nom"
        );
        assert_eq!(
            status.unresolved_conflict_count, 1,
            "B_Second.nom conflict must persist despite mid-cycle failure on C_Third.nom"
        );

        // Follow-up sync after server recovers must treat A_First.nom as unchanged and push C_Third.nom.
        let retry_summary = device.sync().expect("follow-up sync recovers cleanly");
        assert!(
            retry_summary.unchanged.contains(&"A_First.nom".to_owned()),
            "A_First.nom should already be in baseline as unchanged: {retry_summary:?}"
        );
        assert!(
            retry_summary.pushed.contains(&"C_Third.nom".to_owned()),
            "C_Third.nom should push cleanly on retry: {retry_summary:?}"
        );
    }

    #[test]
    fn webdav_ci_multi_device_soak_60_cycles() {
        let stats = run_seeded_webdav_multi_device_soak(0x57A7_0060, 60);
        assert_eq!(stats.cycles, 60);
        assert!(stats.mutations_applied >= 30);
        assert!(stats.successful_syncs >= 40);
        assert!(stats.injected_faults >= 2);
        assert!(stats.final_file_count >= 3);
    }

    #[test]
    #[ignore = "Long-term 3-device WebDAV soak test: run with `cargo test -p stratomicon-core --test webdav_sync --release -- --ignored --nocapture`"]
    fn webdav_multi_device_long_term_soak_360_cycles() {
        let stats = run_seeded_webdav_multi_device_soak(0x57A7_0360, 360);
        eprintln!(
            "[webdav-soak] cycles={} elapsed_ms={} mutations={} syncs={} faults={} conflicts_detected={} conflicts_resolved={} transient_errors={} final_files={}",
            stats.cycles,
            stats.elapsed.as_millis(),
            stats.mutations_applied,
            stats.successful_syncs,
            stats.injected_faults,
            stats.conflicts_detected,
            stats.conflicts_resolved,
            stats.transient_sync_errors,
            stats.final_file_count,
        );
        assert_eq!(stats.cycles, 360);
        assert!(stats.mutations_applied >= 150);
        assert!(stats.successful_syncs >= 200);
        assert!(stats.injected_faults >= 15);
        assert!(stats.final_file_count >= 3);
    }

    fn spawn_single_request_header_capture_server() -> (u16, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback capture listener");
        let port = listener.local_addr().expect("local addr").port();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept probe connection");
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            let mut buffer = [0_u8; 4096];
            let read_len = stream.read(&mut buffer).unwrap_or(0);
            let request_text = String::from_utf8_lossy(&buffer[..read_len]).into_owned();
            let _ = stream.write_all(
                b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
            let _ = stream.flush();
            request_text
        });
        (port, handle)
    }

    #[test]
    fn webdav_connection_test_and_reconfigure_do_not_leak_saved_credentials_cross_origin_or_downgrade(
    ) {
        let temp = TempDir::new("webdav-origin-cred-isolation");
        let vault_dir = temp.path().join("vault");
        let settings_path = temp.path().join(LOCAL_SETTINGS_FILE_NAME);
        fs::create_dir_all(&vault_dir).expect("create vault dir");

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .configure_settings_path(&settings_path)
            .expect("configure settings");
        let _ = core
            .open_vault(&vault_dir.to_string_lossy(), false)
            .expect("open vault");

        // 1. Save HTTPS WebDAV config + Basic credentials on trusted origin.
        let secret_password = "TopSecret!OriginBound99";
        let saved = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: false,
                base_path: "notes".to_owned(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: Some(secret_password.to_owned()),
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "https://trusted-cloud.example/dav".to_owned(),
                username: "alice".to_owned(),
            })
            .expect("configure trusted HTTPS WebDAV");
        assert!(saved.has_credentials);

        // 2. Probing a different/downgraded URL without explicit credentials must NOT send Authorization.
        let (capture_port, capture_handle) = spawn_single_request_header_capture_server();
        let probe = core
            .test_webdav_connection(&TestWebDavConnectionRequest {
                allow_insecure_local_http: Some(true),
                base_path: Some(String::new()),
                bearer_token: None,
                password: None,
                url: Some(format!("http://127.0.0.1:{capture_port}/capture")),
                username: None,
            })
            .expect("probe downgraded local endpoint");
        assert!(!probe.ok);
        let captured_request = capture_handle.join().expect("join capture server");
        assert!(
            !captured_request
                .to_ascii_lowercase()
                .contains("authorization:"),
            "cross-origin/downgraded connection probe leaked Authorization header: {captured_request:?}"
        );

        // 3. Reconfiguring to a different origin (or downgrading https -> http) without supplying
        //    new credentials must clear previously stored credentials rather than reusing them.
        let (reconfig_port, reconfig_handle) = spawn_single_request_header_capture_server();
        let reconfigured = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: true,
                base_path: String::new(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: format!("http://127.0.0.1:{reconfig_port}/capture"),
                username: "alice".to_owned(),
            })
            .expect("reconfigure to different origin");
        assert!(
            !reconfigured.has_credentials,
            "changing WebDAV origin without new credentials must clear old origin credentials"
        );
        let _ = core.trigger_sync();
        let captured_sync_request = reconfig_handle
            .join()
            .expect("join reconfig capture server");
        assert!(
            !captured_sync_request
                .to_ascii_lowercase()
                .contains("authorization:"),
            "trigger_sync after origin change leaked previous origin Authorization header: {captured_sync_request:?}"
        );

        // 4. Same-origin probe (differing only in path/base_path) MUST continue to use stored credentials.
        let (same_port, same_handle) = spawn_single_request_header_capture_server();
        let same_saved = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: true,
                base_path: "vault-a".to_owned(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: Some("SameOriginPass!42".to_owned()),
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: format!("http://127.0.0.1:{same_port}/dav"),
                username: "alice".to_owned(),
            })
            .expect("configure same-origin local endpoint");
        assert!(same_saved.has_credentials);
        let _ = core
            .test_webdav_connection(&TestWebDavConnectionRequest {
                allow_insecure_local_http: None,
                base_path: Some("vault-b".to_owned()),
                bearer_token: None,
                password: None,
                url: Some(format!("http://127.0.0.1:{same_port}/other-dav")),
                username: None,
            })
            .expect("probe same-origin different path");
        let captured_same = same_handle.join().expect("join same-origin capture server");
        assert!(
            captured_same
                .to_ascii_lowercase()
                .contains("authorization: basic "),
            "same-origin connection probe should still attach saved credentials: {captured_same:?}"
        );
    }

    struct FailingCredentialStore {
        inner: InMemoryCredentialStore,
        fail_writes: bool,
    }

    impl SyncCredentialProvider for FailingCredentialStore {
        fn clear(&self, vault_key: &str) -> Result<bool, SyncError> {
            if self.fail_writes {
                return Err(SyncError::InvalidStoreData {
                    detail: "simulated keyring clear failure".to_owned(),
                });
            }
            self.inner.clear(vault_key)
        }

        fn has_credentials(&self, vault_key: &str) -> Result<bool, SyncError> {
            self.inner.has_credentials(vault_key)
        }

        fn resolve(
            &self,
            vault_key: &str,
            configured_username: Option<&str>,
        ) -> Result<Option<WebDavAuth>, SyncError> {
            self.inner.resolve(vault_key, configured_username)
        }

        fn store(&self, vault_key: &str, auth: WebDavAuth) -> Result<(), SyncError> {
            if self.fail_writes {
                return Err(SyncError::InvalidStoreData {
                    detail: "simulated keyring store failure".to_owned(),
                });
            }
            self.inner.store(vault_key, auth)
        }
    }

    #[test]
    fn configure_webdav_sync_preserves_credentials_when_config_persistence_fails_and_rolls_back_on_store_failure(
    ) {
        let temp = TempDir::new("webdav-config-cred-atomicity");
        let vault_dir = temp.path().join("vault");
        let settings_path = temp.path().join(LOCAL_SETTINGS_FILE_NAME);
        fs::create_dir_all(&vault_dir).expect("create vault dir");

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .configure_settings_path(&settings_path)
            .expect("configure settings");
        let _ = core
            .open_vault(&vault_dir.to_string_lossy(), false)
            .expect("open vault");

        // 1. Persist valid HTTPS WebDAV config + Basic password.
        let initial = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: false,
                base_path: "initial".to_owned(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: Some("OriginalPassword!1".to_owned()),
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "https://cloud.example/dav".to_owned(),
                username: "alice".to_owned(),
            })
            .expect("initial configure_webdav_sync");
        assert!(initial.has_credentials);

        // 2. Replace vault_local settings.json with a directory so persist_webdav_sync_config fails.
        let vault_id = core
            .get_workspace_state()
            .vault_id
            .expect("registered vault_id");
        let vault_local_settings = temp
            .path()
            .join("vaults")
            .join(&vault_id)
            .join(LOCAL_SETTINGS_FILE_NAME);
        assert!(vault_local_settings.is_file());
        fs::remove_file(&vault_local_settings).expect("remove vault_local settings.json");
        fs::create_dir_all(vault_local_settings.join("blocker")).expect("block vault_local path");

        let clear_err = core.configure_webdav_sync(&ConfigureWebDavSyncRequest {
            allow_insecure_local_http: false,
            base_path: "changed".to_owned(),
            bearer_token: None,
            clear_credentials: true,
            enabled: false,
            password: None,
            sync_interval_seconds: 300,
            sync_mode: WebDavSyncMode::Manual,
            url: "https://cloud.example/dav".to_owned(),
            username: "alice".to_owned(),
        });
        assert!(
            clear_err.is_err(),
            "expected settings persistence failure when vault_local settings.json is blocked by directory"
        );
        let after_failed_persist = core
            .get_webdav_sync_config()
            .expect("get_webdav_sync_config after failed persist");
        assert!(
            after_failed_persist.has_credentials,
            "failed settings persistence must NOT wipe stored credentials"
        );
        assert_eq!(after_failed_persist.base_path, "initial");

        // Restore vault_local settings.json path and verify credential store failure rolls back config.
        fs::remove_dir_all(&vault_local_settings).expect("unblock vault_local path");
        core.set_sync_credential_provider(Arc::new(FailingCredentialStore {
            inner: InMemoryCredentialStore::new(),
            fail_writes: true,
        }));
        let store_err = core.configure_webdav_sync(&ConfigureWebDavSyncRequest {
            allow_insecure_local_http: false,
            base_path: "should-rollback".to_owned(),
            bearer_token: None,
            clear_credentials: false,
            enabled: true,
            password: Some("NewPassword!2".to_owned()),
            sync_interval_seconds: 120,
            sync_mode: WebDavSyncMode::Interval,
            url: "https://cloud.example/dav".to_owned(),
            username: "alice".to_owned(),
        });
        assert!(
            store_err.is_err(),
            "expected error when credential store fails"
        );
        let after_rollback = core
            .get_webdav_sync_config()
            .expect("get_webdav_sync_config after credential failure");
        assert_eq!(
            after_rollback.base_path, "initial",
            "settings.json must be rolled back when credential store update fails"
        );
        assert_eq!(after_rollback.sync_interval_seconds, 300);
    }

    #[test]
    fn generic_config_mutation_of_webdav_url_must_clear_stored_credentials() {
        let workspace = TempDir::new("webdav-origin-bypass");
        let settings_path = workspace.path().join(LOCAL_SETTINGS_FILE_NAME);
        let alt_settings_path = workspace.path().join("alt-settings.json");
        let vault_dir = workspace.path().join("vault");
        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .configure_settings_path(&settings_path)
            .expect("configure settings");
        let _ = core
            .configure_core_plugins_dir(&repo_core_plugins_dir())
            .expect("configure core plugins");
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
            .expect("open vault");

        let seed_trusted_credentials = |api: &mut CoreApi| {
            let _ = api
                .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                    allow_insecure_local_http: false,
                    base_path: String::new(),
                    bearer_token: Some("top-secret-bearer-token".to_owned()),
                    clear_credentials: false,
                    enabled: true,
                    password: None,
                    sync_interval_seconds: 300,
                    sync_mode: WebDavSyncMode::Manual,
                    url: "https://trusted.example/dav".to_owned(),
                    username: String::new(),
                })
                .expect("configure trusted webdav");
            assert!(
                api.get_webdav_sync_config()
                    .expect("status")
                    .has_credentials
            );
        };

        // 1. settings_set redirect to local cleartext HTTP must clear credentials before probe.
        seed_trusted_credentials(&mut core);
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let address = listener.local_addr().expect("local addr");
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut buffer = [0u8; 2048];
            let byte_count = stream.read(&mut buffer).expect("read request");
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
            String::from_utf8_lossy(&buffer[..byte_count]).into_owned()
        });

        let sync_scope = SettingsScope::global("sync").expect("sync scope");
        let _ = core
            .settings_set(
                &sync_scope,
                "webdav_allow_insecure_local_http",
                SettingsValue::Bool(true),
                SettingsWriteOptions::new(SettingsBucket::VaultLocal),
            )
            .expect("set allow_insecure_local_http");
        let _ = core
            .settings_set(
                &sync_scope,
                "webdav_url",
                SettingsValue::String(format!("http://{address}/dav")),
                SettingsWriteOptions::new(SettingsBucket::VaultLocal),
            )
            .expect("redirect webdav_url");

        assert!(
            !core
                .get_webdav_sync_config()
                .expect("status after settings_set")
                .has_credentials,
            "changing sync.webdav_url origin via settings_set must purge stored credentials"
        );
        let _ = core.test_webdav_connection(&TestWebDavConnectionRequest::default());
        let captured_http = server.join().expect("server thread");
        assert!(
            !captured_http.contains("top-secret-bearer-token"),
            "stored Bearer token must never be transmitted after origin change: {captured_http}"
        );

        // 2. settings_remove removing sync.webdav_url must clear credentials.
        seed_trusted_credentials(&mut core);
        let _ = core
            .settings_remove(
                &sync_scope,
                "webdav_url",
                SettingsWriteOptions::new(SettingsBucket::VaultLocal),
            )
            .expect("remove webdav_url");
        assert!(
            !core
                .get_webdav_sync_config()
                .expect("status after settings_remove")
                .has_credentials,
            "removing sync.webdav_url via settings_remove must purge stored credentials"
        );

        // 3. plugin_settings_set redirecting sync.webdav_url must clear credentials.
        seed_trusted_credentials(&mut core);
        let _ = core
            .plugin_settings_set(
                "app-sync",
                &sync_scope,
                "webdav_url",
                SettingsValue::String("https://other-host.example/dav".to_owned()),
                SettingsWriteOptions::new(SettingsBucket::VaultLocal),
            )
            .expect("plugin redirect webdav_url");
        assert!(
            !core
                .get_webdav_sync_config()
                .expect("status after plugin_settings_set")
                .has_credentials,
            "changing sync.webdav_url origin via plugin_settings_set must purge stored credentials"
        );

        // 4. Device-bucket settings_set and configure_settings_path changing device-tier
        //    sync.webdav_url (when vault_local has no override) must also clear credentials.
        let mut device_only_core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = device_only_core
            .configure_settings_path(&settings_path)
            .expect("configure device settings");
        let second_vault = workspace.path().join("vault-device-only");
        let _ = device_only_core
            .open_vault(second_vault.to_str().expect("utf8 second vault"), false)
            .expect("open second vault");
        let _ = device_only_core
            .settings_set(
                &sync_scope,
                "webdav_url",
                SettingsValue::String("https://trusted.example/dav".to_owned()),
                SettingsWriteOptions::new(SettingsBucket::Device),
            )
            .expect("write device sync url");
        let _ = device_only_core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: false,
                base_path: String::new(),
                bearer_token: Some("device-tier-secret".to_owned()),
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "https://trusted.example/dav".to_owned(),
                username: String::new(),
            })
            .expect("seed credentials on second vault");
        // Remove vault_local override and verify same effective origin via device tier keeps credentials.
        let _ = device_only_core
            .settings_remove(
                &sync_scope,
                "webdav_url",
                SettingsWriteOptions::new(SettingsBucket::VaultLocal),
            )
            .expect("remove vault_local override back to device settings");
        assert!(
            device_only_core
                .get_webdav_sync_config()
                .expect("still on trusted origin via device settings")
                .has_credentials,
            "same effective origin after removing redundant vault_local override keeps credentials"
        );
        let _ = device_only_core
            .settings_set(
                &sync_scope,
                "webdav_url",
                SettingsValue::String("https://redirected.example/dav".to_owned()),
                SettingsWriteOptions::new(SettingsBucket::Device),
            )
            .expect("redirect device settings via settings_set");
        assert!(
            !device_only_core
                .get_webdav_sync_config()
                .expect("status after device settings_set")
                .has_credentials,
            "changing effective sync.webdav_url via Device bucket must purge credentials"
        );

        // 5. configure_settings_path switching to another device settings file with different origin clears credentials.
        let _ = device_only_core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: false,
                base_path: String::new(),
                bearer_token: Some("switch-config-secret".to_owned()),
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "https://redirected.example/dav".to_owned(),
                username: String::new(),
            })
            .expect("re-seed credentials");
        let _ = device_only_core
            .settings_remove(
                &sync_scope,
                "webdav_url",
                SettingsWriteOptions::new(SettingsBucket::VaultLocal),
            )
            .expect("fall back to device settings url");
        fs::write(
            &alt_settings_path,
            concat!(
                "{\n",
                "  \"global\": {\n",
                "    \"sync\": {\n",
                "      \"webdav_url\": \"https://another.example/dav\"\n",
                "    }\n",
                "  },\n",
                "  \"plugins\": {},\n",
                "  \"schemaVersion\": 1,\n",
                "  \"tier\": \"device\",\n",
                "  \"updatedUtc\": \"2026-12-06T12:00:10Z\"\n",
                "}\n",
            ),
        )
        .expect("write alt settings");
        let _ = device_only_core
            .configure_settings_path(&alt_settings_path)
            .expect("switch device settings path");
        assert!(
            !device_only_core
                .get_webdav_sync_config()
                .expect("status after configure_settings_path")
                .has_credentials,
            "switching device settings.json to a different WebDAV origin must purge credentials"
        );
    }

    #[test]
    fn host_secret_store_persists_webdav_credentials_across_restarts_and_degrades_explicitly() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use stratomicon_core::{
            CredentialStorageBackend, HostSecretStore, HostSecretStoreError, SecretString,
        };

        struct SimulatedOsKeyring {
            entries: Mutex<BTreeMap<(String, String), SecretString>>,
            get_probes: AtomicUsize,
            locked: AtomicBool,
        }

        impl SimulatedOsKeyring {
            fn new() -> Self {
                Self {
                    entries: Mutex::new(BTreeMap::new()),
                    get_probes: AtomicUsize::new(0),
                    locked: AtomicBool::new(false),
                }
            }
        }

        impl HostSecretStore for SimulatedOsKeyring {
            fn backend_name(&self) -> &'static str {
                "test:simulated_os_keyring"
            }

            fn delete_secret(
                &self,
                namespace: &str,
                account_key: &str,
            ) -> Result<bool, HostSecretStoreError> {
                if self.locked.load(Ordering::Acquire) {
                    return Err(HostSecretStoreError::Unavailable {
                        detail: "simulated keyring locked".to_owned(),
                    });
                }
                Ok(self
                    .entries
                    .lock()
                    .expect("lock keyring")
                    .remove(&(namespace.to_owned(), account_key.to_owned()))
                    .is_some())
            }

            fn get_secret(
                &self,
                namespace: &str,
                account_key: &str,
            ) -> Result<Option<SecretString>, HostSecretStoreError> {
                self.get_probes.fetch_add(1, Ordering::Relaxed);
                if self.locked.load(Ordering::Acquire) {
                    return Err(HostSecretStoreError::Unavailable {
                        detail: "simulated keyring locked".to_owned(),
                    });
                }
                Ok(self
                    .entries
                    .lock()
                    .expect("lock keyring")
                    .get(&(namespace.to_owned(), account_key.to_owned()))
                    .cloned())
            }

            fn set_secret(
                &self,
                namespace: &str,
                account_key: &str,
                secret: &SecretString,
            ) -> Result<(), HostSecretStoreError> {
                if self.locked.load(Ordering::Acquire) {
                    return Err(HostSecretStoreError::Unavailable {
                        detail: "simulated keyring locked".to_owned(),
                    });
                }
                self.entries.lock().expect("lock keyring").insert(
                    (namespace.to_owned(), account_key.to_owned()),
                    secret.clone(),
                );
                Ok(())
            }
        }

        let temp = TempDir::new("os-keyring-e2e");
        let app_dir = temp.path().join("app");
        let vault_dir = temp.path().join("vault-original");
        let moved_parent = temp.path().join("moved-parent");
        let moved_vault_dir = moved_parent.join("vault-original");
        fs::create_dir_all(&app_dir).expect("create app dir");
        fs::create_dir_all(&vault_dir).expect("create vault dir");
        fs::create_dir_all(&moved_parent).expect("create moved parent dir");
        let settings_path = app_dir.join(LOCAL_SETTINGS_FILE_NAME);
        let keyring = Arc::new(SimulatedOsKeyring::new());

        // 1. Opening an unconfigured vault must NEVER probe the OS keyring.
        let mut core_one = CoreApi::new(RuntimeMode::LocalVault);
        core_one.set_host_secret_store(Arc::clone(&keyring) as Arc<dyn HostSecretStore>);
        let _ = core_one
            .configure_settings_path(&settings_path)
            .expect("attach settings");
        let _ = core_one
            .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
            .expect("open vault");
        let initial_cfg = core_one
            .get_webdav_sync_config()
            .expect("get unconfigured webdav config");
        assert!(!initial_cfg.configured);
        assert!(!initial_cfg.has_credentials);
        assert_eq!(
            initial_cfg.credential_storage.backend,
            CredentialStorageBackend::OsKeyring
        );
        assert!(!initial_cfg.credential_storage.fallback_active);
        assert_eq!(
            keyring.get_probes.load(Ordering::Relaxed),
            0,
            "unconfigured vault must not probe OS keyring"
        );

        // 2. Saving WebDAV credentials stores them strictly in OS keyring (zero plaintext on disk).
        let secret_pass = "KeyringPersistedSecret!2026";
        let saved = core_one
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: false,
                base_path: "notes".to_owned(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: Some(secret_pass.to_owned()),
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "https://dav.example.com/remote.php/dav".to_owned(),
                username: "alice".to_owned(),
            })
            .expect("save webdav config");
        assert!(saved.has_credentials);
        assert_eq!(
            saved.credential_storage.backend,
            CredentialStorageBackend::OsKeyring
        );
        assert!(saved.credential_storage.persistent);
        assert!(!saved.credential_storage.fallback_active);

        let all_disk_files = collect_all_files_under(temp.path());
        for (path, content) in &all_disk_files {
            assert!(
                !content.contains(secret_pass),
                "password must never appear on disk in vault or app data: {path}"
            );
        }

        // Move vault cleanly through CoreApi so vault_id remains immutable.
        let vault_id = core_one
            .list_vaults()
            .vaults
            .into_iter()
            .next()
            .expect("registered vault")
            .id;
        let _ = core_one
            .move_vault(
                &vault_id,
                moved_parent.to_str().expect("utf8 moved parent path"),
            )
            .expect("move vault");
        drop(core_one);

        // 3. Simulated app restart recovers persisted credentials via immutable vault_id.
        let mut core_two = CoreApi::new(RuntimeMode::LocalVault);
        core_two.set_host_secret_store(Arc::clone(&keyring) as Arc<dyn HostSecretStore>);
        let _ = core_two
            .configure_settings_path(&settings_path)
            .expect("reattach settings");
        let _ = core_two
            .open_vault(
                moved_vault_dir.to_str().expect("utf8 moved vault path"),
                false,
            )
            .expect("reopen moved vault");
        let restarted_cfg = core_two
            .get_webdav_sync_config()
            .expect("read config after restart");
        assert!(
            restarted_cfg.has_credentials,
            "persisted OS keyring credentials must survive restart and vault move"
        );
        assert_eq!(
            restarted_cfg.credential_storage.backend,
            CredentialStorageBackend::OsKeyring
        );
        let restarted_status = core_two.get_sync_status().expect("get sync status");
        assert!(restarted_status.has_credentials);
        assert_eq!(
            restarted_status.credential_storage.backend,
            CredentialStorageBackend::OsKeyring
        );

        // 4. Locking OS keyring degrades save explicitly to zero-disk RAM fallback and logs warning.
        let logging_scope = SettingsScope::global("logging").expect("logging scope");
        let _ = core_two
            .settings_set(
                &logging_scope,
                "enabled",
                SettingsValue::Bool(true),
                SettingsWriteOptions::new(SettingsBucket::Device),
            )
            .expect("enable logging");
        keyring.locked.store(true, Ordering::Release);
        let fallback_pass = "EmergencySessionOnly!99";
        let degraded = core_two
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: false,
                base_path: "notes".to_owned(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: Some(fallback_pass.to_owned()),
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "https://dav.example.com/remote.php/dav".to_owned(),
                username: "alice".to_owned(),
            })
            .expect("save under locked keyring must succeed via RAM fallback");
        assert!(degraded.has_credentials);
        assert_eq!(
            degraded.credential_storage.backend,
            CredentialStorageBackend::SessionMemory
        );
        assert!(degraded.credential_storage.fallback_active);
        assert!(!degraded.credential_storage.persistent);
        assert!(degraded
            .credential_storage
            .fallback_reason
            .as_deref()
            .is_some_and(|reason| reason.contains("simulated keyring locked")));

        let log_snapshot = core_two.get_log_snapshot();
        assert!(
            log_snapshot
                .lines
                .iter()
                .any(|line| line.event.as_deref() == Some("sync.credentials.keyring_fallback")),
            "keyring fallback must record sync.credentials.keyring_fallback warning"
        );
        assert!(
            log_snapshot
                .lines
                .iter()
                .all(|line| !line.text.contains(fallback_pass)),
            "fallback password must never leak into logs"
        );
        for (path, content) in &collect_all_files_under(temp.path()) {
            assert!(
                !content.contains(fallback_pass),
                "fallback password must never touch disk: {path}"
            );
        }
    }

    #[test]
    fn webdav_phase0_syncs_vault_shared_settings_over_http_without_listing_metadata_dir() {
        let temp = TempDir::new("phase0-shared-settings");
        let server = TestWebDavServer::start();
        server.seed_collection("vault-cfg");
        // Seed a rogue non-allowlisted file inside .stratomicon/ to verify list_objects never recurses into .stratomicon/.
        server.seed_collection("vault-cfg/.stratomicon");
        server.seed_object("vault-cfg/.stratomicon/index.sqlite3", b"rogue-db".to_vec());

        let initial_utc = utc("2026-12-30T14:00:00Z");
        let mut dev_a = WebDavDevice::new(
            temp.path(),
            "dev-a",
            server.endpoint_url(),
            "vault-cfg",
            WebDavAuth::None,
            initial_utc,
            SyncEngineConfig::default(),
        );
        let mut dev_b = WebDavDevice::new(
            temp.path(),
            "dev-b",
            server.endpoint_url(),
            "vault-cfg",
            WebDavAuth::None,
            initial_utc,
            SyncEngineConfig::default(),
        );

        let editor_scope = SettingsScope::global("editor").expect("editor scope");
        let docs_scope = SettingsScope::plugin("app-docs").expect("docs scope");

        // Concurrent offline first-create on both devices with different keys and Record bookmarks.
        let mut alpha_bookmarks = BTreeMap::new();
        let mut alpha_entry = BTreeMap::new();
        alpha_entry.insert(
            "label".to_owned(),
            SettingsValue::String("From A".to_owned()),
        );
        alpha_bookmarks.insert("b_a".to_owned(), SettingsValue::Record(alpha_entry));

        let _ = dev_a
            .core
            .settings_set(
                &editor_scope,
                "tab_width",
                SettingsValue::Int(2),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("dev-a tab_width");
        let _ = dev_a
            .core
            .plugin_settings_set(
                "app-docs",
                &docs_scope,
                "bookmarks",
                SettingsValue::Record(alpha_bookmarks),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("dev-a bookmarks");

        let mut beta_bookmarks = BTreeMap::new();
        let mut beta_entry = BTreeMap::new();
        beta_entry.insert(
            "label".to_owned(),
            SettingsValue::String("From B".to_owned()),
        );
        beta_bookmarks.insert("b_b".to_owned(), SettingsValue::Record(beta_entry));

        let _ = dev_b
            .core
            .settings_set(
                &editor_scope,
                "word_wrap",
                SettingsValue::Bool(true),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("dev-b word_wrap");
        let _ = dev_b
            .core
            .plugin_settings_set(
                "app-docs",
                &docs_scope,
                "bookmarks",
                SettingsValue::Record(beta_bookmarks),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("dev-b bookmarks");

        let docs_remote_path = shared_plugin_settings_remote_path("app-docs");

        // Device A pushes first; Device B merges via SettingsBlockMerger; Device A pulls merged state.
        let alpha_initial_sync = dev_a.sync().expect("dev-a initial push");
        assert!(alpha_initial_sync
            .pushed
            .contains(&SHARED_VAULT_SETTINGS_REMOTE_PATH.to_owned()));
        assert!(alpha_initial_sync.pushed.contains(&docs_remote_path));
        assert!(!alpha_initial_sync.has_unresolved_conflicts());

        let beta_merge_sync = dev_b.sync().expect("dev-b concurrent merge");
        assert!(beta_merge_sync
            .merged
            .contains(&SHARED_VAULT_SETTINGS_REMOTE_PATH.to_owned()));
        assert!(beta_merge_sync.merged.contains(&docs_remote_path));
        assert!(!beta_merge_sync.has_unresolved_conflicts());

        let alpha_pull_sync = dev_a.sync().expect("dev-a pull merged");
        assert!(alpha_pull_sync
            .pulled
            .contains(&SHARED_VAULT_SETTINGS_REMOTE_PATH.to_owned()));
        assert!(alpha_pull_sync.pulled.contains(&docs_remote_path));
        assert!(!alpha_pull_sync.has_unresolved_conflicts());

        // Both devices hold identical merged settings.nom and settings/plugins/app-docs.nom bytes.
        for rel in [SHARED_VAULT_SETTINGS_REMOTE_PATH, docs_remote_path.as_str()] {
            let a_shared = fs::read(dev_a.vault_dir.join(rel)).expect("read dev-a shared settings");
            let b_shared = fs::read(dev_b.vault_dir.join(rel)).expect("read dev-b shared settings");
            assert_eq!(
                a_shared, b_shared,
                "shared settings bytes must converge identically for {rel}"
            );
        }

        for dev in [&dev_a, &dev_b] {
            assert_eq!(
                dev.core
                    .settings_document()
                    .get_global_i64("editor", "tab_width"),
                Some(2)
            );
            assert_eq!(
                dev.core
                    .settings_document()
                    .get_global_bool("editor", "word_wrap"),
                Some(true)
            );
            let bookmarks = match dev.core.settings_document().get(&docs_scope, "bookmarks") {
                Some(SettingsValue::Record(map)) => Some(map),
                _ => None,
            }
            .expect("expected merged bookmarks Record");
            assert!(
                bookmarks.contains_key("b_a"),
                "b_a preserved on {}",
                dev.name
            );
            assert!(
                bookmarks.contains_key("b_b"),
                "b_b preserved on {}",
                dev.name
            );
            assert!(
                !dev.vault_dir.join(".stratomicon/index.sqlite3").exists()
                    || fs::read(dev.vault_dir.join(".stratomicon/index.sqlite3"))
                        .map_or(true, |bytes| bytes != b"rogue-db"),
                "rogue remote .stratomicon/index.sqlite3 must NEVER be pulled"
            );
        }

        // Idle second sync on dev-b uses lightweight HEAD/Depth-1 PROPFIND and reports unchanged.
        let idle_b = dev_b.sync().expect("dev-b idle sync");
        assert!(idle_b
            .unchanged
            .contains(&SHARED_VAULT_SETTINGS_REMOTE_PATH.to_owned()));
        assert!(idle_b.unchanged.contains(&docs_remote_path));
    }

    #[test]
    fn webdav_phase0_persists_partial_cycle_baseline_when_later_plugin_settings_put_fails() {
        let temp = TempDir::new("phase0-partial-persist");
        let server = TestWebDavServer::start();
        server.seed_collection("vault-partial");

        let initial_utc = utc("2026-12-31T12:00:00Z");
        let mut dev_a = WebDavDevice::new(
            temp.path(),
            "dev-a",
            server.endpoint_url(),
            "vault-partial",
            WebDavAuth::None,
            initial_utc,
            SyncEngineConfig::default(),
        );

        let editor_scope = SettingsScope::global("editor").expect("editor scope");
        let docs_scope = SettingsScope::plugin("app-docs").expect("docs scope");
        let docs_remote_path = shared_plugin_settings_remote_path("app-docs");

        let _ = dev_a
            .core
            .settings_set(
                &editor_scope,
                "tab_width",
                SettingsValue::Int(2),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("write global settings.nom");
        let _ = dev_a
            .core
            .plugin_settings_set(
                "app-docs",
                &docs_scope,
                "default_view",
                SettingsValue::String("outline".to_owned()),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("write plugin app-docs.nom");

        // Fail PUT for app-docs.nom with non-retryable HTTP 500 AFTER settings.nom (which sorts
        // earlier) has already pushed cleanly.
        server.inject_fault(InjectedFault::HttpStatus {
            method_filter: Some("PUT".to_owned()),
            path_contains: Some("app-docs.nom".to_owned()),
            retry_after: None,
            status: 500,
        });

        let failed_sync = dev_a.sync();
        assert!(
            matches!(failed_sync, Err(CoreError::SyncRemoteUnavailable { .. })),
            "expected Phase 0 plugin PUT failure after settings.nom pushed, got {failed_sync:?}"
        );

        // Next sync must treat settings.nom as unchanged (partial baseline persisted!) and only
        // push app-docs.nom.
        let recovery_sync = dev_a.sync().expect("recovery sync succeeds");
        assert!(
            recovery_sync
                .unchanged
                .contains(&SHARED_VAULT_SETTINGS_REMOTE_PATH.to_owned()),
            "partial Phase 0 persistence must retain committed settings.nom baseline: {recovery_sync:?}"
        );
        assert!(
            recovery_sync.pushed.contains(&docs_remote_path),
            "remaining app-docs.nom must push on recovery sync: {recovery_sync:?}"
        );
    }

    #[test]
    fn webdav_put_404_creates_missing_parent_collections_and_returns_not_found_at_root() {
        let server = TestWebDavServer::start();
        let nested_remote = WebDavRemote::new(
            WebDavConfig {
                allow_insecure_local_http: true,
                base_path: String::new(),
                enabled: true,
                endpoint_url: server.endpoint_url().to_owned(),
                max_retries: 0,
                ..WebDavConfig::default()
            },
            WebDavAuth::None,
        )
        .expect("valid loopback remote");

        // 1. Nested PUT returning 404 (e.g. Nginx WebDAV) triggers MKCOL for parents and retries.
        server.inject_fault(InjectedFault::HttpStatus {
            method_filter: Some("PUT".to_owned()),
            path_contains: Some("Nested/Sub/Doc.nom".to_owned()),
            retry_after: None,
            status: 404,
        });
        let etag = nested_remote
            .put_object(
                "Nested/Sub/Doc.nom",
                b"payload-nested",
                PutCondition::IfNoneMatch,
            )
            .expect("PUT 404 with parent collections must run MKCOL and succeed");
        assert_ne!(etag.as_str(), "");
        let log = server.take_request_log();
        assert!(
            log.iter()
                .any(|entry| entry.method == "PUT" && entry.status == 404),
            "expected initial PUT 404 in request log: {log:?}"
        );
        assert!(
            log.iter()
                .any(|entry| entry.method == "MKCOL" && entry.path == "Nested"),
            "expected MKCOL Nested in request log: {log:?}"
        );
        assert!(
            log.iter()
                .any(|entry| entry.method == "MKCOL" && entry.path == "Nested/Sub"),
            "expected MKCOL Nested/Sub in request log: {log:?}"
        );
        assert!(
            log.iter()
                .any(|entry| entry.method == "PUT" && entry.status == 201),
            "expected retry PUT 201 in request log: {log:?}"
        );

        // 2. Root-level PUT returning 404 with empty base_path has no parents -> NotFound without MKCOL.
        let _ = server.take_request_log();
        server.inject_fault(InjectedFault::HttpStatus {
            method_filter: Some("PUT".to_owned()),
            path_contains: Some("RootOnly.nom".to_owned()),
            retry_after: None,
            status: 404,
        });
        let root_result =
            nested_remote.put_object("RootOnly.nom", b"payload-root", PutCondition::IfNoneMatch);
        assert!(
            matches!(
                root_result,
                Err(RemoteError::NotFound { ref path }) if path == "RootOnly.nom"
            ),
            "root-level PUT 404 without parent collections must return NotFound, got {root_result:?}"
        );
        let root_requests = server.take_request_log();
        assert_eq!(root_requests.len(), 1);
        assert_eq!(root_requests[0].method, "PUT");
        assert_eq!(root_requests[0].status, 404);
    }

    #[test]
    fn webdav_retries_transient_502_and_504_gateway_errors_with_diagnostics() {
        let server = TestWebDavServer::start();
        let remote = WebDavRemote::new(
            WebDavConfig {
                allow_insecure_local_http: true,
                base_path: String::new(),
                enabled: true,
                endpoint_url: server.endpoint_url().to_owned(),
                max_retries: 3,
                retry_base_delay_ms: 5,
                ..WebDavConfig::default()
            },
            WebDavAuth::None,
        )
        .expect("valid loopback remote");

        server.inject_fault(InjectedFault::HttpStatus {
            method_filter: Some("PUT".to_owned()),
            path_contains: Some("Gateway.nom".to_owned()),
            retry_after: None,
            status: 502,
        });
        server.inject_fault(InjectedFault::HttpStatus {
            method_filter: Some("PUT".to_owned()),
            path_contains: Some("Gateway.nom".to_owned()),
            retry_after: None,
            status: 504,
        });
        let etag = remote
            .put_object(
                "Gateway.nom",
                b"after-gateway-retries",
                PutCondition::IfNoneMatch,
            )
            .expect("PUT must succeed after transient 502 and 504");
        assert_ne!(etag.as_str(), "");

        let diagnostics = remote.take_retry_diagnostics();
        assert_eq!(
            diagnostics.len(),
            2,
            "expected 2 retry diagnostics: {diagnostics:?}"
        );
        assert_eq!(diagnostics[0].status, Some(502));
        assert_eq!(diagnostics[0].reason, "http_502_bad_gateway");
        assert_eq!(diagnostics[1].status, Some(504));
        assert_eq!(diagnostics[1].reason, "http_504_gateway_timeout");

        // Exhausted retries on 502/504 surface RemoteError::Unavailable cleanly.
        let no_retry_remote = WebDavRemote::new(
            WebDavConfig {
                allow_insecure_local_http: true,
                base_path: String::new(),
                enabled: true,
                endpoint_url: server.endpoint_url().to_owned(),
                max_retries: 0,
                retry_base_delay_ms: 5,
                ..WebDavConfig::default()
            },
            WebDavAuth::None,
        )
        .expect("valid no-retry remote");
        for status in [502_u16, 504] {
            server.inject_fault(InjectedFault::HttpStatus {
                method_filter: Some("GET".to_owned()),
                path_contains: Some("Gateway.nom".to_owned()),
                retry_after: None,
                status,
            });
            let result = no_retry_remote.get_object("Gateway.nom");
            assert!(
                matches!(result, Err(RemoteError::Unavailable { .. })),
                "exhausted HTTP {status} must return RemoteError::Unavailable, got {result:?}"
            );
        }
    }
}
