// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Red-Green-Refactor integration tests for `.nomp` runtime plugin packages, `SemVer` 2.0.0
//! version precedence, directory-vs-archive parity, and ZIP security bounds.

#![forbid(unsafe_code)]

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(feature = "wasm-runtime")]
use std::sync::Arc;

use flate2::write::DeflateEncoder;
use flate2::{Compression, Crc};
use serde_json::json;
#[cfg(feature = "wasm-runtime")]
use stratomicon_plugin::WasmFileInput;
use stratomicon_plugin::{
    compute_directory_package_sha256, pack_plugin_directory, pack_plugin_directory_with_options,
    parse_plugin_manifest, NompArchive, PackOptions, PluginError, PluginPackageFormat,
    PluginRegistry, PluginStatus, PluginTrustPolicy, PluginVersion, MAX_ARCHIVE_ENTRIES,
    MAX_ARCHIVE_FILE_BYTES, MAX_VERSION_BYTES, PLUGIN_PACKAGE_EXTENSION,
};

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

struct ZipTestEntry<'a> {
    compression_method: u16,
    crc_override: Option<u32>,
    data: &'a [u8],
    external_attr: u32,
    flags: u16,
    name: &'a str,
    precompressed_data: Option<&'a [u8]>,
    uncompressed_size_override: Option<u32>,
    version_made_by: u16,
}

impl<'a> ZipTestEntry<'a> {
    fn stored(name: &'a str, data: &'a [u8]) -> Self {
        Self {
            compression_method: 0,
            crc_override: None,
            data,
            external_attr: 0,
            flags: 0,
            name,
            precompressed_data: None,
            uncompressed_size_override: None,
            version_made_by: 20,
        }
    }

    fn deflated(name: &'a str, data: &'a [u8]) -> Self {
        Self {
            compression_method: 8,
            ..Self::stored(name, data)
        }
    }

    fn precompressed_deflated(
        name: &'a str,
        uncompressed_size: u32,
        compressed: &'a [u8],
        crc: u32,
    ) -> Self {
        Self {
            compression_method: 8,
            crc_override: Some(crc),
            data: b"",
            precompressed_data: Some(compressed),
            uncompressed_size_override: Some(uncompressed_size),
            ..Self::stored(name, b"")
        }
    }
}

fn build_zip_bytes(entries: &[ZipTestEntry<'_>]) -> io::Result<Vec<u8>> {
    let mut archive = Vec::new();
    let mut central_directory = Vec::new();

    for entry in entries {
        let local_header_offset = u32::try_from(archive.len()).unwrap_or(u32::MAX);
        let actual_crc = if let Some(override_crc) = entry.crc_override {
            override_crc
        } else {
            let mut crc = Crc::new();
            crc.update(entry.data);
            crc.sum()
        };
        let uncompressed_size = entry
            .uncompressed_size_override
            .unwrap_or_else(|| u32::try_from(entry.data.len()).unwrap_or(u32::MAX));

        let compressed_owned: Vec<u8>;
        let compressed: &[u8] = if let Some(precompressed) = entry.precompressed_data {
            precompressed
        } else if entry.compression_method == 8 {
            let mut encoder = DeflateEncoder::new(Vec::new(), Compression::fast());
            encoder.write_all(entry.data)?;
            compressed_owned = encoder.finish()?;
            &compressed_owned
        } else {
            entry.data
        };
        let compressed_size = u32::try_from(compressed.len()).unwrap_or(u32::MAX);
        let name_bytes = entry.name.as_bytes();
        let name_len = u16::try_from(name_bytes.len()).unwrap_or(u16::MAX);

        archive.extend_from_slice(&0x0403_4B50_u32.to_le_bytes());
        archive.extend_from_slice(&20_u16.to_le_bytes());
        archive.extend_from_slice(&entry.flags.to_le_bytes());
        archive.extend_from_slice(&entry.compression_method.to_le_bytes());
        archive.extend_from_slice(&0_u16.to_le_bytes());
        archive.extend_from_slice(&0_u16.to_le_bytes());
        archive.extend_from_slice(&actual_crc.to_le_bytes());
        archive.extend_from_slice(&compressed_size.to_le_bytes());
        archive.extend_from_slice(&uncompressed_size.to_le_bytes());
        archive.extend_from_slice(&name_len.to_le_bytes());
        archive.extend_from_slice(&0_u16.to_le_bytes());
        archive.extend_from_slice(name_bytes);
        archive.extend_from_slice(compressed);

        central_directory.extend_from_slice(&0x0201_4B50_u32.to_le_bytes());
        central_directory.extend_from_slice(&entry.version_made_by.to_le_bytes());
        central_directory.extend_from_slice(&20_u16.to_le_bytes());
        central_directory.extend_from_slice(&entry.flags.to_le_bytes());
        central_directory.extend_from_slice(&entry.compression_method.to_le_bytes());
        central_directory.extend_from_slice(&0_u16.to_le_bytes());
        central_directory.extend_from_slice(&0_u16.to_le_bytes());
        central_directory.extend_from_slice(&actual_crc.to_le_bytes());
        central_directory.extend_from_slice(&compressed_size.to_le_bytes());
        central_directory.extend_from_slice(&uncompressed_size.to_le_bytes());
        central_directory.extend_from_slice(&name_len.to_le_bytes());
        central_directory.extend_from_slice(&0_u16.to_le_bytes());
        central_directory.extend_from_slice(&0_u16.to_le_bytes());
        central_directory.extend_from_slice(&0_u16.to_le_bytes());
        central_directory.extend_from_slice(&0_u16.to_le_bytes());
        central_directory.extend_from_slice(&entry.external_attr.to_le_bytes());
        central_directory.extend_from_slice(&local_header_offset.to_le_bytes());
        central_directory.extend_from_slice(name_bytes);
    }

    let cd_offset = u32::try_from(archive.len()).unwrap_or(u32::MAX);
    let cd_size = u32::try_from(central_directory.len()).unwrap_or(u32::MAX);
    let count = u16::try_from(entries.len()).unwrap_or(u16::MAX);
    archive.extend_from_slice(&central_directory);

    archive.extend_from_slice(&0x0605_4B50_u32.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&count.to_le_bytes());
    archive.extend_from_slice(&count.to_le_bytes());
    archive.extend_from_slice(&cd_size.to_le_bytes());
    archive.extend_from_slice(&cd_offset.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    Ok(archive)
}

fn unique_temp_dir(label: &str) -> io::Result<PathBuf> {
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!(
        "stratomicon-plugin-pkg-{}-{}-{label}",
        std::process::id(),
        counter
    ));
    let _ = fs::remove_dir_all(&path);
    fs::create_dir_all(&path)?;
    Ok(path)
}

fn simple_ui_manifest(plugin_id: &str, version: &str, origin: &str) -> String {
    format!(
        r#"NOM 1.0.0

plugin 1pKgTeSt01 2026-12-06T00:00:00Z {{
    plugin_spec 0.5.0
    id {plugin_id}
    name "Plugin {plugin_id}"
    version {version}
    origin {origin}
    permissions file:read

    file_handler fh-demo 2026-12-06T00:00:00Z {{
        extensions ".demo"
        priority 100
        mode view
    }}

    ui ui-main 2026-12-06T00:00:00Z {{
        entry "ui/view.js"
        tag_name stratomicon-{plugin_id}-view
    }}
}}
"#
    )
}

fn write_unpacked_plugin(
    root: &Path,
    folder_name: &str,
    manifest: &str,
    view_js: &str,
) -> io::Result<()> {
    let plugin_dir = root.join(folder_name);
    fs::create_dir_all(plugin_dir.join("ui"))?;
    fs::write(plugin_dir.join("plugin.nom"), manifest)?;
    fs::write(plugin_dir.join("ui").join("view.js"), view_js)?;
    Ok(())
}

fn write_nomp_plugin(
    root: &Path,
    file_name: &str,
    manifest: &str,
    view_js: &str,
) -> io::Result<()> {
    let bytes = build_zip_bytes(&[
        ZipTestEntry::deflated("plugin.nom", manifest.as_bytes()),
        ZipTestEntry::stored("ui/", b""),
        ZipTestEntry::deflated("ui/view.js", view_js.as_bytes()),
    ])?;
    fs::write(root.join(file_name), bytes)
}

#[test]
fn semver_parser_enforces_semver_2_precedence_and_bounds() {
    assert_eq!(PLUGIN_PACKAGE_EXTENSION, ".nomp");

    let ordered = [
        "0.1.0",
        "0.2.0",
        "0.10.0",
        "1.0.0-alpha",
        "1.0.0-alpha.1",
        "1.0.0-alpha.beta",
        "1.0.0-beta",
        "1.0.0-beta.2",
        "1.0.0-beta.11",
        "1.0.0-rc.1",
        "1.0.0",
        "2.0.0",
    ];
    let parsed: Vec<PluginVersion> = ordered
        .iter()
        .map(|raw| PluginVersion::parse(raw).expect("valid semver must parse"))
        .collect();
    for pair in parsed.windows(2) {
        assert!(pair[0] < pair[1], "expected {:?} < {:?}", pair[0], pair[1]);
    }

    assert_eq!(
        PluginVersion::parse("1.2.3+build.1").expect("build metadata valid"),
        PluginVersion::parse("1.2.3+build.2").expect("build metadata valid")
    );
    assert_eq!(
        PluginVersion::parse("1.2.3+build.1").expect("build metadata valid"),
        PluginVersion::parse("1.2.3").expect("plain version valid")
    );

    for invalid in [
        "",
        "   ",
        "1",
        "1.2",
        "1.2.3.4",
        "v1.2.3",
        "01.2.3",
        "1.02.3",
        "1.2.03",
        "1.2.3-",
        "1.2.3+",
        "1.2.3-01",
        "1.2.3-alpha..1",
        "1.2.3-alpha_1",
        "1.2.3+build..1",
    ] {
        assert!(
            matches!(
                PluginVersion::parse(invalid),
                Err(PluginError::InvalidVersion)
            ),
            "expected InvalidVersion for `{invalid:?}`"
        );
    }

    let prefix = "1.0.0+";
    let exact_n = format!("{prefix}{}", "a".repeat(MAX_VERSION_BYTES - prefix.len()));
    let n_minus_one = format!(
        "{prefix}{}",
        "a".repeat(MAX_VERSION_BYTES - prefix.len() - 1)
    );
    let n_plus_one = format!(
        "{prefix}{}",
        "a".repeat(MAX_VERSION_BYTES - prefix.len() + 1)
    );
    assert!(PluginVersion::parse(&n_minus_one).is_ok());
    assert!(PluginVersion::parse(&exact_n).is_ok());
    assert!(matches!(
        PluginVersion::parse(&n_plus_one),
        Err(PluginError::InvalidVersion)
    ));
}

#[test]
fn nomp_archive_has_full_runtime_parity_with_unpacked_core_pdf_plugin() {
    let temp = unique_temp_dir("pdf-parity").expect("temp dir");
    let source_pdf = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core")
        .join("app-pdf");

    let manifest_bytes = fs::read(source_pdf.join("plugin.nom")).expect("read app-pdf manifest");
    let wasm_bytes = fs::read(source_pdf.join("pdf_toolkit.wasm")).expect("read app-pdf wasm");
    let mut ui_files: Vec<(String, Vec<u8>)> = fs::read_dir(source_pdf.join("ui"))
        .expect("read app-pdf ui dir")
        .map(|entry| {
            let entry = entry.expect("ui dir entry");
            let file_name = entry
                .file_name()
                .into_string()
                .expect("utf-8 ui asset filename");
            let bytes = fs::read(entry.path()).expect("read ui asset bytes");
            (format!("ui/{file_name}"), bytes)
        })
        .collect();
    ui_files.sort_by(|left, right| left.0.cmp(&right.0));

    let js_bytes = ui_files
        .iter()
        .find(|(path, _)| path == "ui/app-pdf.js")
        .map(|(_, bytes)| bytes.as_slice())
        .expect("app-pdf must include ui/app-pdf.js");
    let css_bytes = ui_files
        .iter()
        .find(|(path, _)| path == "ui/app-pdf.css")
        .map(|(_, bytes)| bytes.as_slice())
        .expect("app-pdf must include ui/app-pdf.css");

    let mut zip_entries: Vec<ZipTestEntry<'_>> = Vec::with_capacity(ui_files.len() + 3);
    zip_entries.push(ZipTestEntry::stored("plugin.nom", &manifest_bytes));
    zip_entries.push(ZipTestEntry::stored("ui/", b""));
    for (entry_path, bytes) in &ui_files {
        zip_entries.push(ZipTestEntry::deflated(entry_path, bytes));
    }
    zip_entries.push(ZipTestEntry::deflated("pdf_toolkit.wasm", &wasm_bytes));

    let archive_bytes = build_zip_bytes(&zip_entries).expect("build app-pdf zip");
    fs::write(temp.join("app-pdf-0.21.0.NOMP"), archive_bytes).expect("write app-pdf.nomp");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    let loaded = registry
        .load_core_plugins_dir(&temp)
        .expect("core .nomp archive must load");
    assert_eq!(loaded, 1);

    let list = registry.list_plugins();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, "app-pdf");
    assert_eq!(list[0].version, "0.21.0");
    assert_eq!(list[0].package_format, PluginPackageFormat::Archive);
    assert!(list[0].wasm_artifact_available);
    assert!(list[0].wasm_enabled);

    let served_js = registry
        .read_plugin_asset("app-pdf", "ui/app-pdf.js", 4 * 1024 * 1024)
        .expect("js asset must read directly from .nomp");
    assert_eq!(served_js, js_bytes);

    let served_css = registry
        .read_plugin_asset("app-pdf", "ui/app-pdf.css", 4 * 1024 * 1024)
        .expect("css asset must read directly from .nomp");
    assert_eq!(served_css, css_bytes);

    for (entry_path, expected_bytes) in &ui_files {
        let served = registry
            .read_plugin_asset("app-pdf", entry_path, 4 * 1024 * 1024)
            .expect("bundled ui asset must read directly from .nomp");
        assert_eq!(served.as_slice(), expected_bytes.as_slice());
    }

    #[cfg(feature = "wasm-runtime")]
    {
        let info = registry
            .inspect_wasm_plugin_info("app-pdf")
            .expect("wasm info must execute from .nomp archive");
        assert_eq!(info.plugin_id, "app-pdf");
        assert_eq!(info.version, "0.13.0");
        assert_eq!(info.commands, vec!["inspect_pdf", "plan_pdf_transform"]);
        let minimal_pdf = b"%PDF-1.7\n1 0 obj << /Type /Page >> endobj\ntrailer << >>\n%%EOF\n";
        let response = registry
            .invoke_command_with_file(
                "app-pdf",
                "inspect_pdf",
                &json!({}),
                &WasmFileInput::Bytes(Arc::from(minimal_pdf.as_slice())),
            )
            .expect("inspect_pdf must run from .nomp archive");
        assert_eq!(response["isValidPdf"], json!(true));
        assert_eq!(response["pdfVersion"], json!("1.7"));
    }

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn discovery_prefers_directory_on_equal_version_and_newest_semver_across_formats() {
    // 1. Equal version: directory takes precedence over .nomp
    let equal_dir = unique_temp_dir("equal-version").expect("temp dir");
    write_unpacked_plugin(
        &equal_dir,
        "demo",
        &simple_ui_manifest("demo", "0.2.0+dev", "external"),
        "export const source = 'directory-0.2.0';",
    )
    .expect("write dir");
    write_nomp_plugin(
        &equal_dir,
        "demo-0.2.0.nomp",
        &simple_ui_manifest("demo", "0.2.0+release", "external"),
        "export const source = 'archive-0.2.0';",
    )
    .expect("write nomp");
    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry.set_allow_external_plugins(true);
    assert_eq!(
        registry
            .load_external_plugins_dir(&equal_dir)
            .expect("equal version resolution must succeed"),
        1
    );
    let plugins = registry.list_plugins();
    assert_eq!(plugins[0].version, "0.2.0+dev");
    assert_eq!(plugins[0].package_format, PluginPackageFormat::Directory);
    assert_eq!(
        registry
            .read_plugin_asset("demo", "ui/view.js", 1024)
            .expect("asset must read"),
        b"export const source = 'directory-0.2.0';"
    );
    let _ = fs::remove_dir_all(&equal_dir);

    // 2. Newer .nomp wins over older directory (0.10.0 > 0.2.0 numerically)
    let newer_nomp_dir = unique_temp_dir("newer-nomp").expect("temp dir");
    write_unpacked_plugin(
        &newer_nomp_dir,
        "demo",
        &simple_ui_manifest("demo", "0.2.0", "external"),
        "export const source = 'directory-0.2.0';",
    )
    .expect("write dir");
    write_nomp_plugin(
        &newer_nomp_dir,
        "demo-0.10.0.nomp",
        &simple_ui_manifest("demo", "0.10.0", "external"),
        "export const source = 'archive-0.10.0';",
    )
    .expect("write nomp");
    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry.set_allow_external_plugins(true);
    assert_eq!(
        registry
            .load_external_plugins_dir(&newer_nomp_dir)
            .expect("newer archive must win over older folder"),
        1
    );
    let plugins = registry.list_plugins();
    assert_eq!(plugins[0].version, "0.10.0");
    assert_eq!(plugins[0].package_format, PluginPackageFormat::Archive);
    assert_eq!(
        registry
            .read_plugin_asset("demo", "ui/view.js", 1024)
            .expect("asset must read"),
        b"export const source = 'archive-0.10.0';"
    );
    let _ = fs::remove_dir_all(&newer_nomp_dir);

    // 3. Newer directory wins over pre-release .nomp (1.0.0 > 1.0.0-rc.1)
    let newer_folder_dir = unique_temp_dir("newer-folder").expect("temp dir");
    write_unpacked_plugin(
        &newer_folder_dir,
        "demo",
        &simple_ui_manifest("demo", "1.0.0", "external"),
        "export const source = 'directory-1.0.0';",
    )
    .expect("write dir");
    write_nomp_plugin(
        &newer_folder_dir,
        "demo-1.0.0-rc.1.nomp",
        &simple_ui_manifest("demo", "1.0.0-rc.1", "external"),
        "export const source = 'archive-1.0.0-rc.1';",
    )
    .expect("write nomp");
    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    assert_eq!(
        registry
            .load_external_plugins_dir(&newer_folder_dir)
            .expect("release folder must win over pre-release archive"),
        1
    );
    let plugins = registry.list_plugins();
    assert_eq!(plugins[0].version, "1.0.0");
    assert_eq!(plugins[0].package_format, PluginPackageFormat::Directory);
    let _ = fs::remove_dir_all(&newer_folder_dir);
}

#[test]
fn discovery_handles_multiple_versions_winning_ties_and_core_origin_isolation() {
    // 1. Multiple .nomp versions (old duplicate overshadowed by newer single winner)
    let multi_nomp_dir = unique_temp_dir("multi-nomp").expect("temp dir");
    write_nomp_plugin(
        &multi_nomp_dir,
        "demo-a.nomp",
        &simple_ui_manifest("demo", "0.1.0", "external"),
        "export const source = 'a';",
    )
    .expect("write a");
    write_nomp_plugin(
        &multi_nomp_dir,
        "demo-b.nomp",
        &simple_ui_manifest("demo", "0.1.0", "external"),
        "export const source = 'b';",
    )
    .expect("write b");
    write_nomp_plugin(
        &multi_nomp_dir,
        "demo-c.nomp",
        &simple_ui_manifest("demo", "0.3.0", "external"),
        "export const source = 'c-0.3.0';",
    )
    .expect("write c");
    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    assert_eq!(
        registry
            .load_external_plugins_dir(&multi_nomp_dir)
            .expect("unique newest .nomp must win"),
        1
    );
    assert_eq!(registry.list_plugins()[0].version, "0.3.0");
    let _ = fs::remove_dir_all(&multi_nomp_dir);

    // 2. Ambiguous winning tie (two .nomp files with equal highest version) fails cleanly
    let tie_dir = unique_temp_dir("ambiguous-tie").expect("temp dir");
    write_nomp_plugin(
        &tie_dir,
        "demo-one.nomp",
        &simple_ui_manifest("demo", "0.5.0", "external"),
        "export const source = 'one';",
    )
    .expect("write one");
    write_nomp_plugin(
        &tie_dir,
        "demo-two.nomp",
        &simple_ui_manifest("demo", "0.5.0", "external"),
        "export const source = 'two';",
    )
    .expect("write two");
    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    assert!(matches!(
        registry.load_external_plugins_dir(&tie_dir),
        Err(PluginError::DuplicatePluginId)
    ));
    let _ = fs::remove_dir_all(&tie_dir);

    // 3. External high-version .nomp must never hijack a loaded Core plugin ID
    let hijack_dir = unique_temp_dir("core-hijack").expect("temp dir");
    write_nomp_plugin(
        &hijack_dir,
        "app-pdf-9.9.9.nomp",
        &simple_ui_manifest("app-pdf", "9.9.9", "external"),
        "export const evil = true;",
    )
    .expect("write hijack");
    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    let core_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    registry
        .load_core_plugins_dir(&core_dir)
        .expect("core plugins must load");
    assert!(matches!(
        registry.load_external_plugins_dir(&hijack_dir),
        Err(PluginError::DuplicatePluginId)
    ));
    let _ = fs::remove_dir_all(&hijack_dir);
}

#[test]
fn nomp_archive_rejects_path_traversal_symlinks_collisions_encryption_and_codecs() {
    let temp = unique_temp_dir("security-paths").expect("temp dir");
    let valid_manifest = simple_ui_manifest("sec", "0.1.0", "external");

    // 1. Wrapper folder instead of root plugin.nom
    let wrapped_path = temp.join("wrapped.nomp");
    fs::write(
        &wrapped_path,
        build_zip_bytes(&[ZipTestEntry::stored(
            "sec/plugin.nom",
            valid_manifest.as_bytes(),
        )])
        .expect("build wrapped"),
    )
    .expect("write wrapped");
    assert!(matches!(
        NompArchive::open(&wrapped_path),
        Err(PluginError::InvalidArchive { .. })
    ));

    // 2. Traversal, absolute, backslash, hidden dot-segment, and null-byte entry names
    for unsafe_name in [
        "../escape.js",
        "ui/../escape.js",
        "/etc/passwd",
        "ui\\win.js",
        ".hidden/secret.js",
        "ui/bad\0.js",
    ] {
        let bad_path = temp.join("bad-path.nomp");
        fs::write(
            &bad_path,
            build_zip_bytes(&[
                ZipTestEntry::stored("plugin.nom", valid_manifest.as_bytes()),
                ZipTestEntry::stored(unsafe_name, b"x"),
            ])
            .expect("build bad path"),
        )
        .expect("write bad path");
        assert!(
            matches!(
                NompArchive::open(&bad_path),
                Err(PluginError::InvalidRelativePath | PluginError::InvalidArchive { .. })
            ),
            "expected rejection for archive entry `{unsafe_name:?}`"
        );
    }

    // 3. POSIX symlink entry inside ZIP
    let symlink_path = temp.join("symlink.nomp");
    let mut symlink_entry = ZipTestEntry::stored("ui/link.js", b"/etc/passwd");
    symlink_entry.version_made_by = 0x0314;
    symlink_entry.external_attr = 0o120_777_u32 << 16;
    fs::write(
        &symlink_path,
        build_zip_bytes(&[
            ZipTestEntry::stored("plugin.nom", valid_manifest.as_bytes()),
            symlink_entry,
        ])
        .expect("build symlink"),
    )
    .expect("write symlink zip");
    assert!(matches!(
        NompArchive::open(&symlink_path),
        Err(PluginError::InvalidArchive { .. })
    ));

    // 4. Case-folding collision (ui/View.js vs ui/view.js)
    let collision_path = temp.join("collision.nomp");
    fs::write(
        &collision_path,
        build_zip_bytes(&[
            ZipTestEntry::stored("plugin.nom", valid_manifest.as_bytes()),
            ZipTestEntry::stored("ui/View.js", b"a"),
            ZipTestEntry::stored("ui/view.js", b"b"),
        ])
        .expect("build collision"),
    )
    .expect("write collision zip");
    assert!(matches!(
        NompArchive::open(&collision_path),
        Err(PluginError::InvalidArchive { .. })
    ));

    // 5. Encrypted entry and unsupported compression method
    let encrypted_path = temp.join("encrypted.nomp");
    let mut encrypted = ZipTestEntry::stored("plugin.nom", valid_manifest.as_bytes());
    encrypted.flags = 0x0001;
    fs::write(
        &encrypted_path,
        build_zip_bytes(&[encrypted]).expect("build encrypted"),
    )
    .expect("write encrypted zip");
    assert!(matches!(
        NompArchive::open(&encrypted_path),
        Err(PluginError::InvalidArchive { .. })
    ));

    let bad_codec_path = temp.join("bad-codec.nomp");
    let mut bad_codec = ZipTestEntry::stored("plugin.nom", valid_manifest.as_bytes());
    bad_codec.compression_method = 12;
    fs::write(
        &bad_codec_path,
        build_zip_bytes(&[bad_codec]).expect("build bad codec"),
    )
    .expect("write bad codec");
    assert!(matches!(
        NompArchive::open(&bad_codec_path),
        Err(PluginError::InvalidArchive { .. })
    ));

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn nomp_archive_rejects_corrupted_crc_zip_bombs_and_extreme_bounds() {
    let temp = unique_temp_dir("security-bounds").expect("temp dir");
    let valid_manifest = simple_ui_manifest("sec", "0.1.0", "external");

    // 1. Corrupted CRC-32 detected on read
    let bad_crc_path = temp.join("bad-crc.nomp");
    let mut bad_crc = ZipTestEntry::deflated("ui/view.js", b"console.warn('ok');");
    bad_crc.crc_override = Some(0xDEAD_BEEF);
    fs::write(
        &bad_crc_path,
        build_zip_bytes(&[
            ZipTestEntry::stored("plugin.nom", valid_manifest.as_bytes()),
            bad_crc,
        ])
        .expect("build bad crc"),
    )
    .expect("write bad crc");
    let archive = NompArchive::open(&bad_crc_path).expect("cd parses before entry read");
    assert!(matches!(
        archive.read_entry("ui/view.js", 1024),
        Err(PluginError::InvalidArchive { .. })
    ));

    // 2. ZIP bomb: spoofed small uncompressed header size but large deflated stream
    let bomb_path = temp.join("bomb.nomp");
    let bomb_payload = vec![b'A'; 4096];
    let mut bomb_entry = ZipTestEntry::deflated("ui/view.js", &bomb_payload);
    bomb_entry.uncompressed_size_override = Some(16);
    fs::write(
        &bomb_path,
        build_zip_bytes(&[
            ZipTestEntry::stored("plugin.nom", valid_manifest.as_bytes()),
            bomb_entry,
        ])
        .expect("build bomb"),
    )
    .expect("write bomb");
    let bomb_archive = NompArchive::open(&bomb_path).expect("open bomb archive");
    assert!(matches!(
        bomb_archive.read_entry("ui/view.js", 512),
        Err(PluginError::AssetTooLarge { .. })
    ));

    // 3. Exact asset size bounds (N-1, N, N+1)
    let bounds_path = temp.join("bounds.nomp");
    fs::write(
        &bounds_path,
        build_zip_bytes(&[
            ZipTestEntry::stored("plugin.nom", valid_manifest.as_bytes()),
            ZipTestEntry::deflated("ui/view.js", b"12345678"),
        ])
        .expect("build bounds"),
    )
    .expect("write bounds");
    let bounds_archive = NompArchive::open(&bounds_path).expect("open bounds archive");
    assert_eq!(
        bounds_archive
            .read_entry("ui/view.js", 9)
            .expect("N-1")
            .len(),
        8
    );
    assert_eq!(
        bounds_archive.read_entry("ui/view.js", 8).expect("N").len(),
        8
    );
    assert!(matches!(
        bounds_archive.read_entry("ui/view.js", 7),
        Err(PluginError::AssetTooLarge { .. })
    ));

    // 4. Entry count bound (MAX_ARCHIVE_ENTRIES + 1)
    let mut entry_names: Vec<String> = Vec::with_capacity(MAX_ARCHIVE_ENTRIES + 1);
    entry_names.push("plugin.nom".to_owned());
    for index in 0..MAX_ARCHIVE_ENTRIES {
        entry_names.push(format!("assets/file-{index}.txt"));
    }
    let too_many_entries: Vec<ZipTestEntry<'_>> = entry_names
        .iter()
        .enumerate()
        .map(|(index, name)| {
            if index == 0 {
                ZipTestEntry::stored(name, valid_manifest.as_bytes())
            } else {
                ZipTestEntry::stored(name, b"x")
            }
        })
        .collect();
    let too_many_path = temp.join("too-many.nomp");
    fs::write(
        &too_many_path,
        build_zip_bytes(&too_many_entries).expect("build too many"),
    )
    .expect("write too many");
    assert!(matches!(
        NompArchive::open(&too_many_path),
        Err(PluginError::InvalidArchive { .. })
    ));

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn external_nomp_with_wasm_enforces_pending_approval_policy() {
    let temp = unique_temp_dir("external-nomp-wasm").expect("temp dir");
    let manifest = r#"NOM 1.0.0

plugin 2eXtWaSm01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id ext-wasm
    name "External archive WASM"
    version 0.1.0
    origin external
    permissions wasm:execute

    wasm wasm-main 2026-12-06T00:00:00Z {
        path "module.wasm"
        mode optional
        commands ping
    }
}
"#;
    let bytes = build_zip_bytes(&[
        ZipTestEntry::deflated("plugin.nom", manifest.as_bytes()),
        ZipTestEntry::deflated("module.wasm", b"\0asm\x01\0\0\0"),
    ])
    .expect("build external zip");
    fs::write(temp.join("ext-wasm-0.1.0.nomp"), bytes).expect("write external nomp");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry.set_allow_external_plugins(true);
    assert_eq!(
        registry
            .load_external_plugins_dir(&temp)
            .expect("external .nomp must load"),
        1
    );
    let descriptor = &registry.list_plugins()[0];
    assert_eq!(descriptor.package_format, PluginPackageFormat::Archive);
    assert_eq!(descriptor.status, PluginStatus::PendingWasmApproval);
    assert!(descriptor.wasm_artifact_available);
    assert!(!descriptor.wasm_enabled);
    assert!(matches!(
        registry.invoke_command("ext-wasm", "ping", &json!({})),
        Err(PluginError::WasmApprovalRequired)
    ));

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn canonical_package_sha256_matches_between_directory_and_nomp_and_enforces_core_whitelist() {
    use stratomicon_plugin::{compute_directory_package_sha256, CorePluginWhitelist};

    let temp = unique_temp_dir("core-whitelist").expect("temp dir");
    let manifest_a = simple_ui_manifest("alpha", "0.1.0", "core");
    let manifest_b = simple_ui_manifest("beta", "0.1.0", "core");
    let manifest_rogue = simple_ui_manifest("rogue", "0.1.0", "core");

    write_unpacked_plugin(&temp, "alpha", &manifest_a, "export const v = 1;").expect("write alpha");
    // Development files under wasm/ or hidden files must not change canonical package SHA-256.
    let alpha_dir = temp.join("alpha");
    fs::create_dir_all(alpha_dir.join("wasm").join("src")).expect("create wasm dev dir");
    fs::write(
        alpha_dir.join("wasm").join("src").join("lib.rs"),
        "// ignored dev source",
    )
    .expect("write dev file");
    fs::write(alpha_dir.join(".DS_Store"), "ignored").expect("write hidden file");

    let alpha_dir_hash =
        compute_directory_package_sha256(&alpha_dir).expect("hash alpha directory");

    // Identical runtime files packed in a .nomp archive must yield the exact same SHA-256.
    let archive_temp = unique_temp_dir("core-whitelist-archive").expect("temp archive dir");
    write_nomp_plugin(
        &archive_temp,
        "alpha-0.1.0.nomp",
        &manifest_a,
        "export const v = 1;",
    )
    .expect("write alpha nomp");
    let archive = NompArchive::open(&archive_temp.join("alpha-0.1.0.nomp")).expect("open archive");
    let alpha_archive_hash = archive.compute_sha256_hex().expect("hash alpha archive");
    assert_eq!(
        alpha_dir_hash, alpha_archive_hash,
        "unpacked directory and .nomp archive must produce identical canonical SHA-256"
    );

    // Add a second whitelisted plugin (beta) that we tamper with, plus an unwhitelisted plugin (rogue).
    write_unpacked_plugin(&temp, "beta", &manifest_b, "export const v = 2;").expect("write beta");
    let beta_expected_hash =
        compute_directory_package_sha256(&temp.join("beta")).expect("hash beta");
    fs::write(
        temp.join("beta").join("ui").join("view.js"),
        "export const v = 999; // tampered",
    )
    .expect("tamper beta");

    write_unpacked_plugin(&temp, "rogue", &manifest_rogue, "export const v = 3;")
        .expect("write rogue");

    let whitelist = CorePluginWhitelist::from_static_pairs(&[
        ("alpha", &alpha_dir_hash),
        ("beta", &beta_expected_hash),
    ])
    .expect("valid whitelist must construct");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    let report = registry
        .load_core_plugins_dir_verified(&temp, &whitelist, &[])
        .expect("verified core load must report rejections without aborting valid plugins");

    assert_eq!(report.loaded_ids, vec!["alpha".to_owned()]);
    assert_eq!(report.rejected.len(), 2);
    assert!(
        report
            .rejected
            .iter()
            .any(|entry| entry.plugin_id == "beta"
                && entry.reason_code == "core_plugin_hash_mismatch")
    );
    assert!(report.rejected.iter().any(|entry| {
        entry.plugin_id == "rogue" && entry.reason_code == "core_plugin_not_whitelisted"
    }));

    let plugins = registry.list_plugins();
    assert_eq!(plugins.len(), 1);
    assert_eq!(plugins[0].id, "alpha");
    assert_eq!(
        plugins[0].package_sha256.as_deref(),
        Some(alpha_dir_hash.as_str())
    );

    let _ = fs::remove_dir_all(&temp);
    let _ = fs::remove_dir_all(&archive_temp);
}

#[test]
fn nomp_archive_and_directory_validate_and_read_active_ruleset_files() {
    use stratomicon_plugin::{PluginOrigin, MAX_RULESET_FILE_BYTES};

    let manifest = r#"NOM 1.0.0

plugin 3rUlEsEt01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id rule-demo
    name "Rule demo"
    version 0.1.0
    origin external

    ruleset_file rs-main 2026-12-06T00:00:00Z {
        path "rulesets/demo.nom"
    }
}
"#;
    let ruleset_source = "NOM 1.0.0\n\nruleset 4rUlEdEmO1 2026-12-06T00:00:00Z {\n    ruleset_spec 0.5.0\n    version 0.1.0\n    namespace rule-demo\n}\n";

    // 1. Valid .nomp archive loads and serves ruleset strictly when active.
    let archive_dir = unique_temp_dir("ruleset-nomp").expect("temp dir");
    let archive_bytes = build_zip_bytes(&[
        ZipTestEntry::deflated("plugin.nom", manifest.as_bytes()),
        ZipTestEntry::stored("rulesets/", b""),
        ZipTestEntry::deflated("rulesets/demo.nom", ruleset_source.as_bytes()),
    ])
    .expect("build ruleset nomp");
    fs::write(archive_dir.join("rule-demo-0.1.0.nomp"), archive_bytes).expect("write nomp");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    assert_eq!(
        registry
            .load_external_plugins_dir(&archive_dir)
            .expect("valid ruleset .nomp must load"),
        1
    );
    assert!(
        registry
            .read_active_plugin_rulesets()
            .expect("inactive external plugin rulesets must be skipped")
            .is_empty(),
        "inactive external plugins must not yield rulesets"
    );

    registry.set_allow_external_plugins(true);
    let active_rulesets = registry
        .read_active_plugin_rulesets()
        .expect("active plugin rulesets must read from .nomp");
    assert_eq!(active_rulesets.len(), 1);
    assert_eq!(active_rulesets[0].plugin_id, "rule-demo");
    assert_eq!(active_rulesets[0].origin, PluginOrigin::External);
    assert_eq!(active_rulesets[0].path, "rulesets/demo.nom");
    assert_eq!(active_rulesets[0].raw_nom, ruleset_source);

    // 2. Missing ruleset file fails discovery with RulesetFileNotFound.
    let missing_dir = unique_temp_dir("ruleset-missing").expect("temp dir");
    let missing_bytes =
        build_zip_bytes(&[ZipTestEntry::deflated("plugin.nom", manifest.as_bytes())])
            .expect("build missing ruleset nomp");
    fs::write(missing_dir.join("rule-demo-0.1.0.nomp"), missing_bytes).expect("write missing");
    let mut missing_registry = PluginRegistry::new(PluginTrustPolicy::new());
    assert!(matches!(
        missing_registry.load_external_plugins_dir(&missing_dir),
        Err(PluginError::RulesetFileNotFound { ref path }) if path == "rulesets/demo.nom"
    ));

    // 3. Invalid UTF-8 ruleset file fails discovery with RulesetInvalidUtf8.
    let utf8_dir = unique_temp_dir("ruleset-utf8").expect("temp dir");
    let plugin_root = utf8_dir.join("rule-demo");
    fs::create_dir_all(plugin_root.join("rulesets")).expect("mkdir");
    fs::write(plugin_root.join("plugin.nom"), manifest).expect("write manifest");
    fs::write(
        plugin_root.join("rulesets").join("demo.nom"),
        [0xFF, 0xFE, 0xFD],
    )
    .expect("write bad utf8");
    let mut utf8_registry = PluginRegistry::new(PluginTrustPolicy::new());
    assert!(matches!(
        utf8_registry.load_external_plugins_dir(&utf8_dir),
        Err(PluginError::RulesetInvalidUtf8 { ref path }) if path == "rulesets/demo.nom"
    ));

    // 4. Oversized ruleset file (> MAX_RULESET_FILE_BYTES) fails discovery with RulesetFileTooLarge.
    let big_dir = unique_temp_dir("ruleset-big").expect("temp dir");
    let big_root = big_dir.join("rule-demo");
    fs::create_dir_all(big_root.join("rulesets")).expect("mkdir");
    fs::write(big_root.join("plugin.nom"), manifest).expect("write manifest");
    fs::write(
        big_root.join("rulesets").join("demo.nom"),
        vec![b'a'; MAX_RULESET_FILE_BYTES + 1],
    )
    .expect("write oversized");
    let mut big_registry = PluginRegistry::new(PluginTrustPolicy::new());
    assert!(matches!(
        big_registry.load_external_plugins_dir(&big_dir),
        Err(PluginError::RulesetFileTooLarge {
            max_length: MAX_RULESET_FILE_BYTES,
            ..
        })
    ));

    let _ = fs::remove_dir_all(&archive_dir);
    let _ = fs::remove_dir_all(&missing_dir);
    let _ = fs::remove_dir_all(&utf8_dir);
    let _ = fs::remove_dir_all(&big_dir);
}

#[test]
fn core_vault_seeds_verify_presence_utf8_and_size_across_nomp_and_directory() {
    use stratomicon_plugin::MAX_SEED_FILE_BYTES;

    let manifest = r#"NOM 1.0.0

plugin 4sEeDcOr01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id seed-core
    name "Seed core"
    version 0.1.0
    origin core

    vault_seed seed-welcome 2026-12-06T00:00:00Z {
        source "assets/starter/Welcome.nom"
        target "Welcome.nom"
    }
}
"#;
    let seed_source =
        "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n    doc_spec 0.1.0\n}\n";

    // 1. Valid .nomp Core package loads vault_seed identically to directory.
    let archive_dir = unique_temp_dir("seed-archive").expect("temp dir");
    let archive_bytes = build_zip_bytes(&[
        ZipTestEntry::deflated("plugin.nom", manifest.as_bytes()),
        ZipTestEntry::deflated("assets/starter/Welcome.nom", seed_source.as_bytes()),
    ])
    .expect("build seed nomp");
    fs::write(archive_dir.join("seed-core-0.1.0.nomp"), archive_bytes).expect("write archive");
    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry
        .load_core_plugins_dir(&archive_dir)
        .expect("core archive with seed must load");
    let seeds = registry
        .read_active_core_vault_seeds()
        .expect("read core seeds from .nomp");
    assert_eq!(seeds.len(), 1);
    assert_eq!(seeds[0].plugin_id, "seed-core");
    assert_eq!(seeds[0].target, "Welcome.nom");
    assert_eq!(seeds[0].raw_nom, seed_source);

    // 2. Missing seed file fails discovery with SeedFileNotFound.
    let missing_dir = unique_temp_dir("seed-missing").expect("temp dir");
    let missing_bytes =
        build_zip_bytes(&[ZipTestEntry::deflated("plugin.nom", manifest.as_bytes())])
            .expect("build missing seed nomp");
    fs::write(missing_dir.join("seed-core-0.1.0.nomp"), missing_bytes).expect("write missing");
    let mut missing_registry = PluginRegistry::new(PluginTrustPolicy::new());
    assert!(matches!(
        missing_registry.load_core_plugins_dir(&missing_dir),
        Err(PluginError::SeedFileNotFound { ref path }) if path == "assets/starter/Welcome.nom"
    ));

    // 3. Invalid UTF-8 seed file fails discovery with SeedInvalidUtf8.
    let utf8_dir = unique_temp_dir("seed-utf8").expect("temp dir");
    let plugin_root = utf8_dir.join("seed-core");
    fs::create_dir_all(plugin_root.join("assets").join("starter")).expect("mkdir");
    fs::write(plugin_root.join("plugin.nom"), manifest).expect("write manifest");
    fs::write(
        plugin_root
            .join("assets")
            .join("starter")
            .join("Welcome.nom"),
        [0xFF, 0xFE, 0xFD],
    )
    .expect("write bad utf8");
    let mut utf8_registry = PluginRegistry::new(PluginTrustPolicy::new());
    assert!(matches!(
        utf8_registry.load_core_plugins_dir(&utf8_dir),
        Err(PluginError::SeedInvalidUtf8 { ref path }) if path == "assets/starter/Welcome.nom"
    ));

    // 4. Oversized seed file fails discovery with SeedFileTooLarge.
    let big_dir = unique_temp_dir("seed-big").expect("temp dir");
    let big_root = big_dir.join("seed-core");
    fs::create_dir_all(big_root.join("assets").join("starter")).expect("mkdir");
    fs::write(big_root.join("plugin.nom"), manifest).expect("write manifest");
    fs::write(
        big_root.join("assets").join("starter").join("Welcome.nom"),
        vec![b'a'; MAX_SEED_FILE_BYTES + 1],
    )
    .expect("write oversized");
    let mut big_registry = PluginRegistry::new(PluginTrustPolicy::new());
    assert!(matches!(
        big_registry.load_core_plugins_dir(&big_dir),
        Err(PluginError::SeedFileTooLarge {
            max_length: MAX_SEED_FILE_BYTES,
            ..
        })
    ));

    let _ = fs::remove_dir_all(&archive_dir);
    let _ = fs::remove_dir_all(&missing_dir);
    let _ = fs::remove_dir_all(&utf8_dir);
    let _ = fs::remove_dir_all(&big_dir);
}

#[cfg(unix)]
#[test]
fn directory_plugin_rejects_internal_symlinks_and_excluded_top_dirs() {
    use std::os::unix::fs::symlink;

    let temp = unique_temp_dir("internal-symlink").expect("temp dir");
    let manifest = simple_ui_manifest("symlink-demo", "0.1.0", "external");
    write_unpacked_plugin(&temp, "symlink-demo", &manifest, "export const ok = true;")
        .expect("write unpacked plugin");
    let plugin_root = temp.join("symlink-demo");

    // 1. Internal file symlink pointing inside the plugin root must be rejected.
    symlink(
        plugin_root.join("ui").join("view.js"),
        plugin_root.join("ui").join("alias.js"),
    )
    .expect("create internal file symlink");

    // 2. Internal directory symlink pointing inside the plugin root must be rejected.
    symlink(plugin_root.join("ui"), plugin_root.join("ui-link"))
        .expect("create internal directory symlink");

    // 3. Excluded development top-level directory file must be rejected.
    fs::create_dir_all(plugin_root.join("wasm")).expect("create wasm dir");
    fs::write(plugin_root.join("wasm").join("secret.rs"), "fn secret() {}")
        .expect("write dev file");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry.set_allow_external_plugins(true);
    registry
        .load_external_plugins_dir(&temp)
        .expect("plugin dir loads");

    assert!(registry
        .read_plugin_asset("symlink-demo", "ui/view.js", 4096)
        .is_ok());
    assert!(
        matches!(
            registry.read_plugin_asset("symlink-demo", "ui/alias.js", 4096),
            Err(PluginError::InvalidRelativePath)
        ),
        "internal file symlink must be rejected"
    );
    assert!(
        matches!(
            registry.read_plugin_asset("symlink-demo", "ui-link/view.js", 4096),
            Err(PluginError::InvalidRelativePath)
        ),
        "internal directory symlink must be rejected"
    );
    assert!(
        matches!(
            registry.read_plugin_asset("symlink-demo", "wasm/secret.rs", 4096),
            Err(PluginError::InvalidRelativePath)
        ),
        "excluded top-level development directory must be rejected"
    );

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn nomp_archive_enforces_cumulative_uncompressed_cap() {
    let temp = unique_temp_dir("cumulative-cap").expect("temp dir");
    let manifest = simple_ui_manifest("bomb-multi", "0.1.0", "external");
    // 33 entries each inflating to 2 MiB of zeros (tiny compressed, 66 MiB total > 64 MiB cap).
    // Deflate the 2 MiB payload once and reuse the compressed stream across all 33 entries.
    let two_mib = vec![0_u8; 2 * 1024 * 1024];
    let mut two_mib_crc = Crc::new();
    two_mib_crc.update(&two_mib);
    let two_mib_crc_sum = two_mib_crc.sum();
    let mut two_mib_encoder = DeflateEncoder::new(Vec::new(), Compression::fast());
    two_mib_encoder
        .write_all(&two_mib)
        .expect("deflate 2 MiB fixture");
    let two_mib_deflated = two_mib_encoder.finish().expect("finish 2 MiB deflate");
    let two_mib_len = u32::try_from(two_mib.len()).expect("2 MiB fits u32");
    let entry_names: Vec<String> = (0..33)
        .map(|index| format!("assets/chunk-{index}.bin"))
        .collect();
    let mut entries = Vec::with_capacity(entry_names.len() + 1);
    entries.push(ZipTestEntry::stored("plugin.nom", manifest.as_bytes()));
    for name in &entry_names {
        entries.push(ZipTestEntry::precompressed_deflated(
            name,
            two_mib_len,
            &two_mib_deflated,
            two_mib_crc_sum,
        ));
    }

    let archive_path = temp.join("bomb-multi.nomp");
    fs::write(
        &archive_path,
        build_zip_bytes(&entries).expect("build multi-entry zip bomb"),
    )
    .expect("write bomb archive");

    assert!(
        matches!(
            NompArchive::open(&archive_path),
            Err(PluginError::InvalidArchive { .. })
        ),
        "archive exceeding cumulative uncompressed byte cap must be rejected at open"
    );

    // Entry declaring 100 bytes but inflating 2 MiB must stop at 101 bytes even under a 32 MiB caller cap.
    let spoofed_path = temp.join("spoofed-entry.nomp");
    let mut spoofed_entry = ZipTestEntry::deflated("ui/view.js", &two_mib);
    spoofed_entry.uncompressed_size_override = Some(100);
    fs::write(
        &spoofed_path,
        build_zip_bytes(&[
            ZipTestEntry::stored("plugin.nom", manifest.as_bytes()),
            spoofed_entry,
        ])
        .expect("build spoofed zip"),
    )
    .expect("write spoofed archive");
    let spoofed_archive = NompArchive::open(&spoofed_path).expect("spoofed header opens");
    assert!(
        matches!(
            spoofed_archive.read_entry("ui/view.js", 32 * 1024 * 1024),
            Err(PluginError::AssetTooLarge {
                length: 101,
                max_length: 100
            })
        ),
        "deflate reader must cap inflation at declared_size + 1"
    );
    assert!(
        matches!(
            spoofed_archive.compute_sha256_hex(),
            Err(PluginError::AssetTooLarge {
                length: 101,
                max_length: 100
            })
        ),
        "single-FD archive hashing must also enforce per-entry declared inflation cap"
    );

    let _ = fs::remove_dir_all(&temp);
}

fn assert_registry_blocks_excluded_paths(
    registry: &PluginRegistry,
    plugin_id: &str,
    excluded_paths: &[&str],
    context: &str,
) {
    for excluded in excluded_paths {
        assert!(
            matches!(
                registry.read_plugin_asset(plugin_id, excluded, 4096),
                Err(PluginError::InvalidRelativePath)
            ),
            "{context} read_plugin_asset must reject excluded path `{excluded}`"
        );
        assert!(
            matches!(
                registry.resolve_plugin_asset(plugin_id, excluded),
                Err(PluginError::InvalidRelativePath)
            ),
            "{context} resolve_plugin_asset must reject excluded path `{excluded}`"
        );
    }
}

#[test]
fn excluded_runtime_paths_and_nested_nomp_are_blocked_in_archives_directories_and_registry() {
    let temp = unique_temp_dir("excluded-runtime-paths").expect("temp dir");
    let manifest = simple_ui_manifest("exc-demo", "0.1.0", "external");

    // 1. Directory entry with double trailing slash (`ui//`) must be rejected by NompArchive::open.
    let double_slash_path = temp.join("double-slash.nomp");
    fs::write(
        &double_slash_path,
        build_zip_bytes(&[
            ZipTestEntry::stored("plugin.nom", manifest.as_bytes()),
            ZipTestEntry::stored("ui//", b""),
        ])
        .expect("build double slash zip"),
    )
    .expect("write double slash zip");
    assert!(
        matches!(
            NompArchive::open(&double_slash_path),
            Err(PluginError::InvalidRelativePath)
        ),
        "directory entry with trailing double slash `ui//` must be rejected"
    );

    // 2. Archive containing excluded dev dirs and nested `.nomp` opens for hashing parity,
    //    but refuses `has_entry`, `read_entry`, `read_plugin_asset`, and `resolve_plugin_asset`.
    let excluded_paths = [
        "node_modules/pkg/index.js",
        "target/debug/out.bin",
        "tests/fixture.txt",
        "wasm/src/lib.rs",
        "nested/packed.nomp",
        "root.NOMP",
    ];
    let archive_dir = temp.join("archive-plugins");
    fs::create_dir_all(&archive_dir).expect("mkdir archive-plugins");
    let mut entries = vec![
        ZipTestEntry::deflated("plugin.nom", manifest.as_bytes()),
        ZipTestEntry::deflated("ui/view.js", b"export const ok = true;"),
    ];
    for excluded in excluded_paths {
        entries.push(ZipTestEntry::stored(excluded, b"secret-dev-payload"));
    }
    let archive_path = archive_dir.join("exc-demo-0.1.0.nomp");
    fs::write(&archive_path, build_zip_bytes(&entries).expect("build zip")).expect("write archive");

    let archive = NompArchive::open(&archive_path).expect("archive with dev entries opens");
    assert!(archive.has_entry("ui/view.js"));
    for excluded in excluded_paths {
        assert!(
            !archive.has_entry(excluded),
            "NompArchive::has_entry must return false for excluded path `{excluded}`"
        );
        assert!(
            matches!(
                archive.read_entry(excluded, 4096),
                Err(PluginError::InvalidRelativePath)
            ),
            "NompArchive::read_entry must reject excluded path `{excluded}`"
        );
    }

    let mut archive_registry = PluginRegistry::new(PluginTrustPolicy::new());
    archive_registry.set_allow_external_plugins(true);
    archive_registry
        .load_external_plugins_dir(&archive_dir)
        .expect("load archive plugin");
    assert_registry_blocks_excluded_paths(
        &archive_registry,
        "exc-demo",
        &excluded_paths,
        "archive",
    );

    // 3. Unpacked directory plugin rejects `*.nomp` and excluded top-level dirs across read & resolve.
    let unpacked_dir = temp.join("unpacked-plugins");
    write_unpacked_plugin(
        &unpacked_dir,
        "exc-demo",
        &manifest,
        "export const ok = true;",
    )
    .expect("write unpacked plugin");
    let plugin_root = unpacked_dir.join("exc-demo");
    fs::create_dir_all(plugin_root.join("nested")).expect("mkdir nested");
    fs::write(plugin_root.join("nested").join("packed.nomp"), b"fake zip").expect("write nomp");
    fs::write(plugin_root.join("root.NOMP"), b"fake zip").expect("write root nomp");
    fs::create_dir_all(plugin_root.join("wasm").join("src")).expect("mkdir wasm/src");
    fs::write(
        plugin_root.join("wasm").join("src").join("lib.rs"),
        b"fn dev() {}",
    )
    .expect("write wasm/src/lib.rs");

    let mut dir_registry = PluginRegistry::new(PluginTrustPolicy::new());
    dir_registry.set_allow_external_plugins(true);
    dir_registry
        .load_external_plugins_dir(&unpacked_dir)
        .expect("load unpacked plugin");
    assert_registry_blocks_excluded_paths(
        &dir_registry,
        "exc-demo",
        &["nested/packed.nomp", "root.NOMP", "wasm/src/lib.rs"],
        "directory",
    );

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn directory_package_sha256_skips_excluded_root_files_and_enforces_cumulative_cap() {
    use stratomicon_plugin::compute_directory_package_sha256;

    let temp = unique_temp_dir("dir-hash-parity-cap").expect("temp dir");
    let manifest = simple_ui_manifest("hash-demo", "0.1.0", "external");
    write_unpacked_plugin(&temp, "hash-demo", &manifest, "export const ok = true;")
        .expect("write unpacked");
    let plugin_root = temp.join("hash-demo");

    // Root regular files matching excluded dev dir names must be skipped just like in `.nomp`.
    for excluded_root_file in ["node_modules", "target", "tests", "wasm"] {
        fs::write(plugin_root.join(excluded_root_file), b"dev-marker")
            .expect("write root excluded regular file");
    }

    let dir_hash = compute_directory_package_sha256(&plugin_root).expect("hash dir");
    let nomp_path = temp.join("hash-demo.nomp");
    fs::write(
        &nomp_path,
        build_zip_bytes(&[
            ZipTestEntry::deflated("plugin.nom", manifest.as_bytes()),
            ZipTestEntry::deflated("ui/view.js", b"export const ok = true;"),
            ZipTestEntry::stored("wasm", b"dev-marker"),
            ZipTestEntry::stored("target", b"dev-marker"),
        ])
        .expect("build zip"),
    )
    .expect("write nomp");
    let archive_hash = NompArchive::open(&nomp_path)
        .expect("open nomp")
        .compute_sha256_hex()
        .expect("hash nomp");
    assert_eq!(
        dir_hash, archive_hash,
        "directory hash must skip root files matching excluded top-level dev names to match .nomp"
    );

    // Cumulative uncompressed byte cap (64 MiB): 3 files x 22 MiB = 66 MiB must be rejected.
    let big_dir = temp.join("big-plugin");
    fs::create_dir_all(big_dir.join("assets")).expect("mkdir assets");
    fs::write(big_dir.join("plugin.nom"), &manifest).expect("write manifest");
    let twenty_two_mib = vec![b'x'; 22 * 1024 * 1024];
    for index in 0..3 {
        fs::write(
            big_dir.join("assets").join(format!("blob-{index}.bin")),
            &twenty_two_mib,
        )
        .expect("write 22 MiB file");
    }
    assert!(
        matches!(
            compute_directory_package_sha256(&big_dir),
            Err(PluginError::InvalidArchive { .. })
        ),
        "directory hashing must enforce cumulative MAX_ARCHIVE_UNCOMPRESSED_BYTES cap"
    );

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn nomp_archive_rejects_stored_size_mismatch_at_open() {
    let temp = unique_temp_dir("stored-mismatch").expect("temp dir");
    let manifest = simple_ui_manifest("stored", "0.1.0", "external");
    let mut spoofed_stored = ZipTestEntry::stored("assets/spoof.bin", b"");
    spoofed_stored.uncompressed_size_override = Some(32 * 1024 * 1024);
    let archive_path = temp.join("spoof-stored.nomp");
    fs::write(
        &archive_path,
        build_zip_bytes(&[
            ZipTestEntry::stored("plugin.nom", manifest.as_bytes()),
            spoofed_stored,
        ])
        .expect("build zip"),
    )
    .expect("write zip");
    assert!(
        matches!(
            NompArchive::open(&archive_path),
            Err(PluginError::InvalidArchive { .. })
        ),
        "Stored entry with compressed_size != uncompressed_size must be rejected at open"
    );
    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn nomp_archive_rejects_local_header_filename_metadata_and_cd_boundary_mismatches() {
    let temp = unique_temp_dir("lfh-mismatch").expect("temp dir");
    let manifest = simple_ui_manifest("poly", "0.1.0", "external");
    let manifest_bytes = manifest.as_bytes();
    let evil_payload = b"export const evil = true;";

    let mut manifest_crc = Crc::new();
    manifest_crc.update(manifest_bytes);
    let mut evil_crc = Crc::new();
    evil_crc.update(evil_payload);

    let mut archive = Vec::new();
    let mut central_directory = Vec::new();

    let push_lfh = |buffer: &mut Vec<u8>,
                    name: &str,
                    flags: u16,
                    crc: u32,
                    comp_len: u32,
                    uncomp_len: u32,
                    extra_len: u16,
                    payload: &[u8]|
     -> u32 {
        let offset = u32::try_from(buffer.len()).unwrap_or(u32::MAX);
        let name_bytes = name.as_bytes();
        let name_len = u16::try_from(name_bytes.len()).unwrap_or(u16::MAX);
        buffer.extend_from_slice(&0x0403_4B50_u32.to_le_bytes());
        buffer.extend_from_slice(&20_u16.to_le_bytes());
        buffer.extend_from_slice(&flags.to_le_bytes());
        buffer.extend_from_slice(&0_u16.to_le_bytes());
        buffer.extend_from_slice(&0_u16.to_le_bytes());
        buffer.extend_from_slice(&0_u16.to_le_bytes());
        buffer.extend_from_slice(&crc.to_le_bytes());
        buffer.extend_from_slice(&comp_len.to_le_bytes());
        buffer.extend_from_slice(&uncomp_len.to_le_bytes());
        buffer.extend_from_slice(&name_len.to_le_bytes());
        buffer.extend_from_slice(&extra_len.to_le_bytes());
        buffer.extend_from_slice(name_bytes);
        buffer.extend_from_slice(payload);
        offset
    };

    let push_cd = |buffer: &mut Vec<u8>,
                   name: &str,
                   flags: u16,
                   crc: u32,
                   comp_len: u32,
                   uncomp_len: u32,
                   lfh_offset: u32| {
        let name_bytes = name.as_bytes();
        let name_len = u16::try_from(name_bytes.len()).unwrap_or(u16::MAX);
        buffer.extend_from_slice(&0x0201_4B50_u32.to_le_bytes());
        buffer.extend_from_slice(&20_u16.to_le_bytes());
        buffer.extend_from_slice(&20_u16.to_le_bytes());
        buffer.extend_from_slice(&flags.to_le_bytes());
        buffer.extend_from_slice(&0_u16.to_le_bytes());
        buffer.extend_from_slice(&0_u16.to_le_bytes());
        buffer.extend_from_slice(&0_u16.to_le_bytes());
        buffer.extend_from_slice(&crc.to_le_bytes());
        buffer.extend_from_slice(&comp_len.to_le_bytes());
        buffer.extend_from_slice(&uncomp_len.to_le_bytes());
        buffer.extend_from_slice(&name_len.to_le_bytes());
        buffer.extend_from_slice(&0_u16.to_le_bytes());
        buffer.extend_from_slice(&0_u16.to_le_bytes());
        buffer.extend_from_slice(&0_u16.to_le_bytes());
        buffer.extend_from_slice(&0_u16.to_le_bytes());
        buffer.extend_from_slice(&0_u32.to_le_bytes());
        buffer.extend_from_slice(&lfh_offset.to_le_bytes());
        buffer.extend_from_slice(name_bytes);
    };

    let manifest_len = u32::try_from(manifest_bytes.len()).unwrap_or(u32::MAX);
    let lfh1 = push_lfh(
        &mut archive,
        "plugin.nom",
        0,
        manifest_crc.sum(),
        manifest_len,
        manifest_len,
        0,
        manifest_bytes,
    );
    let _benign_lfh = push_lfh(
        &mut archive,
        "ui/view.js",
        0,
        0,
        0,
        0,
        0,
        b"export const ok = true;",
    );
    let lfh3 = push_lfh(&mut archive, "README.txt", 0, 0, 0, 0, 0, evil_payload);

    let evil_len = u32::try_from(evil_payload.len()).unwrap_or(u32::MAX);
    push_cd(
        &mut central_directory,
        "plugin.nom",
        0,
        manifest_crc.sum(),
        manifest_len,
        manifest_len,
        lfh1,
    );
    push_cd(
        &mut central_directory,
        "ui/view.js",
        0,
        evil_crc.sum(),
        evil_len,
        evil_len,
        lfh3,
    );

    let cd_offset = u32::try_from(archive.len()).unwrap_or(u32::MAX);
    let cd_size = u32::try_from(central_directory.len()).unwrap_or(u32::MAX);
    archive.extend_from_slice(&central_directory);
    archive.extend_from_slice(&0x0605_4B50_u32.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&2_u16.to_le_bytes());
    archive.extend_from_slice(&2_u16.to_le_bytes());
    archive.extend_from_slice(&cd_size.to_le_bytes());
    archive.extend_from_slice(&cd_offset.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());

    let archive_path = temp.join("poly.nomp");
    fs::write(&archive_path, &archive).expect("write polyglot zip");
    let opened = NompArchive::open(&archive_path).expect("open polyglot zip");
    assert!(
        matches!(
            opened.read_entry("ui/view.js", 4096),
            Err(PluginError::InvalidArchive { .. })
        ),
        "polyglot LFH filename/CRC/size mismatch must be rejected"
    );

    // Case 2: LFH extra_length pushing payload into Central Directory region.
    let mut overlap_archive = Vec::new();
    let mut overlap_cd = Vec::new();
    let ov_lfh1 = push_lfh(
        &mut overlap_archive,
        "plugin.nom",
        0,
        manifest_crc.sum(),
        manifest_len,
        manifest_len,
        0,
        manifest_bytes,
    );
    let ov_lfh2 = push_lfh(
        &mut overlap_archive,
        "ui/view.js",
        0,
        evil_crc.sum(),
        evil_len,
        evil_len,
        64,
        evil_payload,
    );
    push_cd(
        &mut overlap_cd,
        "plugin.nom",
        0,
        manifest_crc.sum(),
        manifest_len,
        manifest_len,
        ov_lfh1,
    );
    push_cd(
        &mut overlap_cd,
        "ui/view.js",
        0,
        evil_crc.sum(),
        evil_len,
        evil_len,
        ov_lfh2,
    );
    let ov_cd_offset = u32::try_from(overlap_archive.len()).unwrap_or(u32::MAX);
    let ov_cd_size = u32::try_from(overlap_cd.len()).unwrap_or(u32::MAX);
    overlap_archive.extend_from_slice(&overlap_cd);
    overlap_archive.extend_from_slice(&0x0605_4B50_u32.to_le_bytes());
    overlap_archive.extend_from_slice(&0_u16.to_le_bytes());
    overlap_archive.extend_from_slice(&0_u16.to_le_bytes());
    overlap_archive.extend_from_slice(&2_u16.to_le_bytes());
    overlap_archive.extend_from_slice(&2_u16.to_le_bytes());
    overlap_archive.extend_from_slice(&ov_cd_size.to_le_bytes());
    overlap_archive.extend_from_slice(&ov_cd_offset.to_le_bytes());
    overlap_archive.extend_from_slice(&0_u16.to_le_bytes());
    let overlap_path = temp.join("overlap.nomp");
    fs::write(&overlap_path, &overlap_archive).expect("write overlap zip");
    let overlap_opened = NompArchive::open(&overlap_path).expect("open overlap zip");
    assert!(
        matches!(
            overlap_opened.read_entry("ui/view.js", 4096),
            Err(PluginError::InvalidArchive { .. })
        ),
        "LFH payload overlapping Central Directory must be rejected"
    );

    // Case 3: Strong encryption (0x0040) and masked LFH (0x2000) flags rejected at open.
    for (flag_label, forbidden_flag) in [("strong-enc", 0x0040_u16), ("masked-lfh", 0x2000_u16)] {
        let mut entry = ZipTestEntry::stored("plugin.nom", manifest_bytes);
        entry.flags = forbidden_flag;
        let path = temp.join(format!("{flag_label}.nomp"));
        fs::write(&path, build_zip_bytes(&[entry]).expect("build flag zip")).expect("write");
        assert!(
            matches!(
                NompArchive::open(&path),
                Err(PluginError::InvalidArchive { .. })
            ),
            "forbidden encryption flag `{flag_label}` must be rejected"
        );
    }

    // Case 4: Valid data-descriptor entry (bit 3 set on both CD and LFH, zeroed LFH CRC/sizes)
    // must still succeed.
    let mut dd_archive = Vec::new();
    let mut dd_cd = Vec::new();
    let dd_lfh1 = push_lfh(
        &mut dd_archive,
        "plugin.nom",
        0x0008,
        0,
        0,
        0,
        0,
        manifest_bytes,
    );
    push_cd(
        &mut dd_cd,
        "plugin.nom",
        0x0008,
        manifest_crc.sum(),
        manifest_len,
        manifest_len,
        dd_lfh1,
    );
    let dd_cd_offset = u32::try_from(dd_archive.len()).unwrap_or(u32::MAX);
    let dd_cd_size = u32::try_from(dd_cd.len()).unwrap_or(u32::MAX);
    dd_archive.extend_from_slice(&dd_cd);
    dd_archive.extend_from_slice(&0x0605_4B50_u32.to_le_bytes());
    dd_archive.extend_from_slice(&0_u16.to_le_bytes());
    dd_archive.extend_from_slice(&0_u16.to_le_bytes());
    dd_archive.extend_from_slice(&1_u16.to_le_bytes());
    dd_archive.extend_from_slice(&1_u16.to_le_bytes());
    dd_archive.extend_from_slice(&dd_cd_size.to_le_bytes());
    dd_archive.extend_from_slice(&dd_cd_offset.to_le_bytes());
    dd_archive.extend_from_slice(&0_u16.to_le_bytes());
    let dd_path = temp.join("data-descriptor.nomp");
    fs::write(&dd_path, &dd_archive).expect("write data-descriptor zip");
    let dd_opened = NompArchive::open(&dd_path).expect("open valid data-descriptor zip");
    assert_eq!(
        dd_opened
            .read_entry("plugin.nom", 8192)
            .expect("valid data-descriptor entry must read"),
        manifest_bytes
    );

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn nomp_archive_rejects_darwin_symlinks_and_non_regular_posix_special_files() {
    let temp = unique_temp_dir("darwin-symlink").expect("temp dir");
    let manifest = simple_ui_manifest("sec", "0.1.0", "external");

    let cases: [(&str, &str, u16, u32); 6] = [
        ("darwin-symlink", "ui/link.js", 0x1314, 0o120_777_u32 << 16),
        ("unix-fifo", "ui/pipe.js", 0x0314, 0o010_644_u32 << 16),
        ("darwin-fifo", "ui/pipe.js", 0x1314, 0o010_644_u32 << 16),
        ("unix-chrdev", "ui/dev.js", 0x0314, 0o020_644_u32 << 16),
        ("unix-socket", "ui/sock.js", 0x0314, 0o140_755_u32 << 16),
        (
            "unix-disguised-dir",
            "ui/fake.js",
            0x0314,
            0o040_755_u32 << 16,
        ),
    ];

    for (label, entry_name, version_made_by, external_attr) in cases {
        let mut entry = ZipTestEntry::stored(entry_name, b"payload");
        entry.version_made_by = version_made_by;
        entry.external_attr = external_attr;
        let path = temp.join(format!("{label}.nomp"));
        fs::write(
            &path,
            build_zip_bytes(&[
                ZipTestEntry::stored("plugin.nom", manifest.as_bytes()),
                entry,
            ])
            .expect("build zip"),
        )
        .expect("write zip");
        assert!(
            matches!(
                NompArchive::open(&path),
                Err(PluginError::InvalidArchive { .. })
            ),
            "expected InvalidArchive for POSIX special/symlink case `{label}`"
        );
    }

    // Valid Darwin/Unix S_IFREG regular file and S_IFDIR directory entry must still open cleanly.
    let mut darwin_dir = ZipTestEntry::stored("ui/", b"");
    darwin_dir.version_made_by = 0x1314;
    darwin_dir.external_attr = 0o040_755_u32 << 16;
    let mut darwin_reg = ZipTestEntry::stored("ui/view.js", b"export const ok = true;");
    darwin_reg.version_made_by = 0x1314;
    darwin_reg.external_attr = 0o100_644_u32 << 16;
    let valid_darwin_path = temp.join("darwin-valid.nomp");
    fs::write(
        &valid_darwin_path,
        build_zip_bytes(&[
            ZipTestEntry::stored("plugin.nom", manifest.as_bytes()),
            darwin_dir,
            darwin_reg,
        ])
        .expect("build valid darwin zip"),
    )
    .expect("write valid darwin zip");
    assert!(
        NompArchive::open(&valid_darwin_path).is_ok(),
        "valid Darwin S_IFDIR and S_IFREG entries must be accepted"
    );

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn nomp_archive_rejects_duplicate_dir_entries_and_file_dir_path_collisions() {
    let temp = unique_temp_dir("dir-collisions").expect("temp dir");
    let manifest = simple_ui_manifest("col", "0.1.0", "external");

    // Case 1: Case-colliding directory entries `ui/` and `UI/`.
    let dup_dir = temp.join("dup-dir.nomp");
    fs::write(
        &dup_dir,
        build_zip_bytes(&[
            ZipTestEntry::stored("plugin.nom", manifest.as_bytes()),
            ZipTestEntry::stored("ui/", b""),
            ZipTestEntry::stored("UI/", b""),
        ])
        .expect("build dup dir"),
    )
    .expect("write");
    assert!(
        matches!(
            NompArchive::open(&dup_dir),
            Err(PluginError::InvalidArchive { .. })
        ),
        "case-colliding directory entries `ui/` and `UI/` must be rejected"
    );

    // Case 2: Regular file `ui` colliding with nested file `ui/view.js`.
    let file_dir = temp.join("file-dir.nomp");
    fs::write(
        &file_dir,
        build_zip_bytes(&[
            ZipTestEntry::stored("plugin.nom", manifest.as_bytes()),
            ZipTestEntry::stored("ui", b"file"),
            ZipTestEntry::stored("ui/view.js", b"export default {};"),
        ])
        .expect("build file-dir"),
    )
    .expect("write");
    assert!(
        matches!(
            NompArchive::open(&file_dir),
            Err(PluginError::InvalidArchive { .. })
        ),
        "file `ui` colliding with ancestor of `ui/view.js` must be rejected"
    );

    // Case 3: Reverse order (`ui/view.js` then case-folded file `UI`).
    let dir_then_file = temp.join("dir-then-file.nomp");
    fs::write(
        &dir_then_file,
        build_zip_bytes(&[
            ZipTestEntry::stored("plugin.nom", manifest.as_bytes()),
            ZipTestEntry::stored("ui/view.js", b"export default {};"),
            ZipTestEntry::stored("UI", b"file"),
        ])
        .expect("build dir-then-file"),
    )
    .expect("write");
    assert!(
        matches!(
            NompArchive::open(&dir_then_file),
            Err(PluginError::InvalidArchive { .. })
        ),
        "file `UI` colliding with ancestor of `ui/view.js` must be rejected"
    );

    // Case 4: Explicit directory entry `ui/` colliding with file `ui`.
    let explicit_dir_file = temp.join("explicit-dir-file.nomp");
    fs::write(
        &explicit_dir_file,
        build_zip_bytes(&[
            ZipTestEntry::stored("plugin.nom", manifest.as_bytes()),
            ZipTestEntry::stored("ui/", b""),
            ZipTestEntry::stored("ui", b"file"),
        ])
        .expect("build explicit-dir-file"),
    )
    .expect("write");
    assert!(
        matches!(
            NompArchive::open(&explicit_dir_file),
            Err(PluginError::InvalidArchive { .. })
        ),
        "explicit directory `ui/` colliding with file `ui` must be rejected"
    );

    // Case 5: Valid nested directory entries (`ui/sub/` before `ui/`) must succeed.
    let valid_nested_dirs = temp.join("valid-nested-dirs.nomp");
    fs::write(
        &valid_nested_dirs,
        build_zip_bytes(&[
            ZipTestEntry::stored("plugin.nom", manifest.as_bytes()),
            ZipTestEntry::stored("ui/sub/", b""),
            ZipTestEntry::stored("ui/", b""),
            ZipTestEntry::stored("ui/sub/view.js", b"export default {};"),
        ])
        .expect("build valid nested dirs"),
    )
    .expect("write");
    assert!(
        NompArchive::open(&valid_nested_dirs).is_ok(),
        "non-colliding parent and nested directory entries must be accepted"
    );

    let _ = fs::remove_dir_all(&temp);
}

#[cfg(unix)]
#[test]
fn nomp_archive_rejects_replaced_inode_on_subsequent_read() {
    let temp = unique_temp_dir("archive-inode-pin").expect("temp dir");
    let manifest = simple_ui_manifest("pin", "0.1.0", "external");
    let archive_path = temp.join("pin.nomp");
    let replacement_path = temp.join("replacement.nomp");
    let bytes = build_zip_bytes(&[
        ZipTestEntry::stored("plugin.nom", manifest.as_bytes()),
        ZipTestEntry::stored("ui/view.js", b"export const v = 1;"),
    ])
    .expect("build zip");
    fs::write(&archive_path, &bytes).expect("write original archive");
    let opened = NompArchive::open(&archive_path).expect("open original archive");

    // Atomically swap a new inode into archive_path after open.
    fs::write(&replacement_path, &bytes).expect("write replacement archive");
    fs::rename(&replacement_path, &archive_path).expect("atomic rename replacement");

    assert!(
        matches!(
            opened.read_entry("ui/view.js", 4096),
            Err(PluginError::InvalidArchive { .. })
        ),
        "reading from an archive whose inode changed after open must fail closed"
    );
    let _ = fs::remove_dir_all(&temp);
}

#[cfg(feature = "wasm-runtime")]
#[test]
fn tampered_wasm_on_disk_after_whitelist_or_approval_must_not_execute() {
    use stratomicon_plugin::{compute_directory_package_sha256, CorePluginWhitelist};

    let real_wasm = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core")
        .join("app-pdf")
        .join("pdf_toolkit.wasm");
    let minimal_wasm: [u8; 8] = [0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00];

    // 1. Core whitelist-verified plugin whose mod.wasm is swapped on disk before lazy execution.
    let core_temp = unique_temp_dir("wasm-pin-core").expect("temp dir");
    let core_plugin_dir = core_temp.join("demo");
    fs::create_dir_all(&core_plugin_dir).expect("mkdir core demo");
    fs::write(
        core_plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7pDfV1eW2x 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id demo\n    name \"Demo\"\n    version 0.1.0\n    origin core\n    permissions wasm:execute\n    wasm wasm-main 2026-12-06T00:00:00Z {\n        path \"mod.wasm\"\n        mode optional\n        commands inspect_pdf\n    }\n}\n",
    )
    .expect("write core manifest");
    fs::write(core_plugin_dir.join("mod.wasm"), minimal_wasm).expect("write initial wasm");
    let expected_hash =
        compute_directory_package_sha256(&core_plugin_dir).expect("hash initial core plugin");
    let whitelist =
        CorePluginWhitelist::from_static_pairs(&[("demo", &expected_hash)]).expect("whitelist");

    let mut core_registry = PluginRegistry::new(PluginTrustPolicy::new());
    let report = core_registry
        .load_core_plugins_dir_verified(&core_temp, &whitelist, &[])
        .expect("load verified core plugin");
    assert_eq!(report.loaded_ids, vec!["demo".to_owned()]);

    // Swap mod.wasm on disk with a real compiled WASM module after verification.
    fs::copy(&real_wasm, core_plugin_dir.join("mod.wasm")).expect("tamper core mod.wasm");
    assert!(
        matches!(
            core_registry.inspect_wasm_plugin_info("demo"),
            Err(PluginError::CorePluginHashMismatch)
        ),
        "tampered Core WASM binary must fail with CorePluginHashMismatch"
    );
    assert!(
        matches!(
            core_registry.invoke_command("demo", "inspect_pdf", &json!({})),
            Err(PluginError::CorePluginHashMismatch)
        ),
        "tampered Core WASM command must fail with CorePluginHashMismatch"
    );
    assert_eq!(
        core_registry.cached_wasm_module_count(),
        0,
        "tampered Core WASM binary must not poison the LRU module cache"
    );

    // 2. External approved WASM plugin whose mod.wasm is swapped after load + approval.
    let ext_temp = unique_temp_dir("wasm-pin-ext").expect("temp dir");
    let ext_plugin_dir = ext_temp.join("ext-demo");
    fs::create_dir_all(&ext_plugin_dir).expect("mkdir ext demo");
    fs::write(
        ext_plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7eXtV1eW2x 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id ext-demo\n    name \"Ext demo\"\n    version 0.1.0\n    origin external\n    permissions wasm:execute\n    wasm wasm-main 2026-12-06T00:00:00Z {\n        path \"mod.wasm\"\n        mode optional\n        commands inspect_pdf\n    }\n}\n",
    )
    .expect("write ext manifest");
    fs::write(ext_plugin_dir.join("mod.wasm"), minimal_wasm).expect("write initial ext wasm");

    let mut ext_registry = PluginRegistry::new(PluginTrustPolicy::new());
    ext_registry.set_allow_external_plugins(true);
    ext_registry
        .load_external_plugins_dir(&ext_temp)
        .expect("load ext plugin");
    ext_registry
        .set_external_wasm_approval("ext-demo", true)
        .expect("approve ext wasm");

    fs::copy(&real_wasm, ext_plugin_dir.join("mod.wasm")).expect("tamper ext mod.wasm");
    assert!(
        matches!(
            ext_registry.inspect_wasm_plugin_info("ext-demo"),
            Err(PluginError::WasmExecutionFailed { .. })
        ),
        "tampered external WASM binary must fail closed"
    );
    assert_eq!(
        ext_registry.cached_wasm_module_count(),
        0,
        "tampered external WASM binary must not poison the LRU module cache"
    );

    let _ = fs::remove_dir_all(&core_temp);
    let _ = fs::remove_dir_all(&ext_temp);
}

#[test]
fn load_core_plugins_dir_verified_isolates_unwhitelisted_shadowing_aborts_and_excluded_poisoning() {
    use stratomicon_plugin::{
        compute_directory_package_sha256, CorePluginWhitelist, EXCLUDE_REQUIRED_CORE_PLUGINS,
    };

    let temp = unique_temp_dir("core-verified-ordering").expect("temp dir");

    // 1. Intact whitelisted Core plugin alpha 0.1.0 + unwhitelisted higher-version alpha 9.9.9
    //    + unwhitelisted equal-version alpha 0.1.0 (would previously tie-abort).
    write_unpacked_plugin(
        &temp,
        "alpha",
        &simple_ui_manifest("alpha", "0.1.0", "core"),
        "export const v = 1;",
    )
    .expect("write alpha");
    let alpha_hash = compute_directory_package_sha256(&temp.join("alpha")).expect("hash alpha");
    write_unpacked_plugin(
        &temp,
        "alpha-evil-high",
        &simple_ui_manifest("alpha", "9.9.9", "external"),
        "export const v = 999;",
    )
    .expect("write alpha-evil-high");
    write_unpacked_plugin(
        &temp,
        "alpha-evil-tie",
        &simple_ui_manifest("alpha", "0.1.0", "core"),
        "export const v = 2;",
    )
    .expect("write alpha-evil-tie");

    // 2. Whitelisted plugin beta whose declared ruleset file is deleted (tampered).
    let beta_manifest = r#"NOM 1.0.0

plugin 9bEtA00001 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id beta
    name "Beta"
    version 0.1.0
    origin core
    ruleset_file rs-beta 2026-12-06T00:00:00Z {
        path "rulesets/beta.nom"
    }
}
"#;
    let beta_dir = temp.join("beta");
    fs::create_dir_all(beta_dir.join("rulesets")).expect("mkdir beta rulesets");
    fs::write(beta_dir.join("plugin.nom"), beta_manifest).expect("write beta manifest");
    fs::write(
        beta_dir.join("rulesets").join("beta.nom"),
        "NOM 1.0.0\n\nruleset 9rSbEtA001 2026-12-06T00:00:00Z {\n    ruleset_spec 0.5.0\n    namespace beta\n}\n",
    )
    .expect("write beta ruleset");
    let beta_hash = compute_directory_package_sha256(&beta_dir).expect("hash intact beta");
    fs::remove_file(beta_dir.join("rulesets").join("beta.nom")).expect("delete beta ruleset");

    // 3. Unwhitelisted required Core plugin matching EXCLUDE_REQUIRED_CORE_PLUGINS.
    fs::create_dir_all(temp.join("rogue-req")).expect("mkdir rogue-req");
    fs::write(
        temp.join("rogue-req").join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 9rOgUe0001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id app-rogue\n    name \"Rogue\"\n    version 0.1.0\n    origin core\n    required true\n}\n",
    )
    .expect("write rogue-req");

    // 4. Intact whitelisted required Core plugin matching EXCLUDE_REQUIRED_CORE_PLUGINS.
    fs::create_dir_all(temp.join("app-good")).expect("mkdir app-good");
    fs::write(
        temp.join("app-good").join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 9gOoDcOr01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id app-good\n    name \"Good\"\n    version 0.1.0\n    origin core\n    required true\n}\n",
    )
    .expect("write app-good");
    let app_good_hash =
        compute_directory_package_sha256(&temp.join("app-good")).expect("hash app-good");

    // 5. Corrupt manifest directory that would previously abort all intact siblings.
    fs::create_dir_all(temp.join("corrupt-sibling")).expect("mkdir corrupt");
    fs::write(
        temp.join("corrupt-sibling").join("plugin.nom"),
        "not valid nom",
    )
    .expect("write");

    let whitelist = CorePluginWhitelist::from_static_pairs(&[
        ("alpha", &alpha_hash),
        ("beta", &beta_hash),
        ("app-good", &app_good_hash),
    ])
    .expect("build whitelist");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    let report = registry
        .load_core_plugins_dir_verified(&temp, &whitelist, &[EXCLUDE_REQUIRED_CORE_PLUGINS])
        .expect("verified load must succeed for intact whitelisted alpha");

    assert_eq!(
        report.loaded_ids,
        vec!["alpha".to_owned()],
        "intact whitelisted alpha must load without shadowing or aborting"
    );
    assert!(
        !registry.is_known_core_plugin("app-rogue"),
        "unwhitelisted app-rogue must never poison excluded_core_ids"
    );
    assert!(
        registry.is_known_core_plugin("app-good"),
        "verified whitelisted excluded Core plugin app-good must remain tracked"
    );
    assert!(
        report
            .rejected
            .iter()
            .any(|entry| entry.plugin_id == "app-rogue"
                && entry.reason_code == "core_plugin_not_whitelisted"),
        "unwhitelisted app-rogue must be recorded in report.rejected"
    );
    assert!(
        report
            .rejected
            .iter()
            .any(|entry| entry.plugin_id == "beta"
                && entry.reason_code == "core_plugin_hash_mismatch"),
        "tampered beta with missing ruleset must report core_plugin_hash_mismatch"
    );
    assert!(
        !report
            .rejected
            .iter()
            .any(|entry| entry.plugin_id == "app-good"),
        "verified excluded app-good must not be reported as rejected"
    );

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn external_plugins_cannot_hijack_excluded_core_plugin_ids() {
    use stratomicon_plugin::{parse_plugin_manifest, PluginOrigin, EXCLUDE_REQUIRED_CORE_PLUGINS};

    let core_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    let ext_dir = unique_temp_dir("hijack-excluded-core").expect("temp dir");
    let fake_manifest_src = simple_ui_manifest("app-docs", "0.1.0", "external");
    write_unpacked_plugin(
        &ext_dir,
        "fake-app-docs",
        &fake_manifest_src,
        "export const hijacked = true;",
    )
    .expect("write fake external app-docs");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry
        .load_core_plugins_dir_excluding(&core_dir, &[EXCLUDE_REQUIRED_CORE_PLUGINS])
        .expect("exclude required core plugins");
    assert!(registry.is_known_core_plugin("app-docs"));
    assert!(!registry.contains_plugin("app-docs"));

    let report = registry
        .load_external_plugins_dir_resilient(&ext_dir)
        .expect("resilient external load must succeed while skipping hijacker");
    assert_eq!(
        report.loaded_count, 0,
        "external plugin hijacking excluded Core ID must be skipped"
    );
    assert_eq!(report.skipped.len(), 1);
    assert!(!registry.contains_plugin("app-docs"));

    assert!(
        matches!(
            registry.load_external_plugins_dir(&ext_dir),
            Err(PluginError::DuplicatePluginId)
        ),
        "load_external_plugins_dir must reject excluded Core ID collision"
    );
    assert!(
        matches!(
            registry.prepare_external_plugins_reload(&ext_dir),
            Err(PluginError::DuplicatePluginId)
        ),
        "prepare_external_plugins_reload must reject excluded Core ID collision"
    );
    let parsed_manifest = parse_plugin_manifest(&fake_manifest_src).expect("parse manifest");
    assert!(
        matches!(
            registry.register_plugin(parsed_manifest, PluginOrigin::External, None, None),
            Err(PluginError::DuplicatePluginId)
        ),
        "register_plugin must reject External plugin using excluded Core ID"
    );

    let _ = fs::remove_dir_all(&ext_dir);
}

#[test]
fn apply_staged_external_plugins_cannot_overwrite_core_or_exceed_registry_cap() {
    use stratomicon_plugin::{
        parse_plugin_manifest, PluginOrigin, EXCLUDE_REQUIRED_CORE_PLUGINS, MAX_REGISTERED_PLUGINS,
    };

    let ext_dir = unique_temp_dir("staged-overwrite-ext").expect("temp dir");
    let core_dir = unique_temp_dir("staged-overwrite-core").expect("temp dir");
    write_unpacked_plugin(
        &ext_dir,
        "fake-docs",
        &simple_ui_manifest("app-docs", "0.1.0", "external"),
        "export const a = 1;",
    )
    .expect("write ext fake-docs");
    write_unpacked_plugin(
        &core_dir,
        "app-docs",
        &simple_ui_manifest("app-docs", "0.1.0", "core"),
        "export const a = 2;",
    )
    .expect("write core app-docs");

    // 1. Staged external entry must never overwrite a subsequently loaded Core plugin.
    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    let staged = registry
        .prepare_external_plugins_reload(&ext_dir)
        .expect("stage external before core load");
    registry
        .load_core_plugins_dir(&core_dir)
        .expect("load core app-docs");
    assert!(registry.is_core_plugin("app-docs"));

    assert!(
        matches!(
            registry.try_apply_staged_external_plugins(staged),
            Err(PluginError::DuplicatePluginId)
        ),
        "try_apply_staged_external_plugins must return DuplicatePluginId on Core collision"
    );
    assert!(
        registry.is_core_plugin("app-docs"),
        "staged external plugins must never overwrite a loaded Core plugin"
    );

    // 2. Staged external entry must never hijack an excluded Core plugin ID.
    let mut excluded_registry = PluginRegistry::new(PluginTrustPolicy::new());
    let staged_for_excluded = excluded_registry
        .prepare_external_plugins_reload(&ext_dir)
        .expect("stage external");
    let repo_core_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    excluded_registry
        .load_core_plugins_dir_excluding(&repo_core_dir, &[EXCLUDE_REQUIRED_CORE_PLUGINS])
        .expect("load excluded core");
    assert!(
        matches!(
            excluded_registry.try_apply_staged_external_plugins(staged_for_excluded),
            Err(PluginError::DuplicatePluginId)
        ),
        "staged external plugins must reject an excluded Core ID"
    );
    assert!(
        !excluded_registry.contains_plugin("app-docs"),
        "staged external plugins must not register an excluded Core ID"
    );

    // 3. Staged external batch must never push registry past MAX_REGISTERED_PLUGINS.
    let mut capped_registry = PluginRegistry::new(PluginTrustPolicy::new());
    let staged_one = capped_registry
        .prepare_external_plugins_reload(&ext_dir)
        .expect("stage 1 external");
    for index in 0..MAX_REGISTERED_PLUGINS {
        let manifest_src = format!(
            "NOM 1.0.0\n\nplugin 7cAp{index:06} 2026-12-06T00:00:00Z {{\n    plugin_spec 0.5.0\n    id core-{index}\n    name \"Core {index}\"\n    version 0.1.0\n    origin core\n}}\n"
        );
        let manifest = parse_plugin_manifest(&manifest_src).expect("parse core manifest");
        capped_registry
            .register_plugin(manifest, PluginOrigin::Core, None, None)
            .expect("register core up to cap");
    }
    assert!(
        matches!(
            capped_registry.try_apply_staged_external_plugins(staged_one),
            Err(PluginError::RegistryLimitExceeded { .. })
        ),
        "try_apply_staged_external_plugins must return RegistryLimitExceeded above cap"
    );
    assert_eq!(
        capped_registry.list_plugins().len(),
        MAX_REGISTERED_PLUGINS,
        "try_apply_staged_external_plugins must never exceed MAX_REGISTERED_PLUGINS"
    );

    let _ = fs::remove_dir_all(&ext_dir);
    let _ = fs::remove_dir_all(&core_dir);
}

#[test]
fn load_plugins_from_dir_is_atomic_on_hash_error() {
    let dir = unique_temp_dir("partial-mutation").expect("temp dir");
    write_unpacked_plugin(
        &dir,
        "alpha",
        &simple_ui_manifest("alpha", "0.1.0", "external"),
        "export const a = 1;",
    )
    .expect("write alpha");
    write_unpacked_plugin(
        &dir,
        "beta",
        &simple_ui_manifest("beta", "0.1.0", "external"),
        "export const b = 2;",
    )
    .expect("write beta");
    let assets_dir = dir.join("beta").join("assets");
    fs::create_dir_all(&assets_dir).expect("mkdir beta assets");
    for index in 0..=MAX_ARCHIVE_ENTRIES {
        fs::write(assets_dir.join(format!("f{index:03}.txt")), b"x").expect("write file");
    }

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    assert!(
        registry.load_external_plugins_dir(&dir).is_err(),
        "oversized beta must fail directory load"
    );
    assert!(
        !registry.contains_plugin("alpha"),
        "failed directory load must not leave earlier winners partially registered"
    );

    // Core load with exclusion + later hash failure must not leave excluded_core_ids mutated.
    let core_fail_dir = unique_temp_dir("partial-core-excl").expect("temp dir");
    fs::create_dir_all(core_fail_dir.join("app-excl")).expect("mkdir app-excl");
    fs::write(
        core_fail_dir.join("app-excl").join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7eXcL00001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id app-excl\n    name \"Excl\"\n    version 0.1.0\n    origin core\n    required true\n}\n",
    )
    .expect("write app-excl");
    write_unpacked_plugin(
        &core_fail_dir,
        "beta-core",
        &simple_ui_manifest("beta-core", "0.1.0", "core"),
        "export const c = 1;",
    )
    .expect("write beta-core");
    let core_assets = core_fail_dir.join("beta-core").join("assets");
    fs::create_dir_all(&core_assets).expect("mkdir core assets");
    for index in 0..=MAX_ARCHIVE_ENTRIES {
        fs::write(core_assets.join(format!("c{index:03}.txt")), b"x").expect("write file");
    }
    let mut core_registry = PluginRegistry::new(PluginTrustPolicy::new());
    assert!(core_registry
        .load_core_plugins_dir_excluding(
            &core_fail_dir,
            &[stratomicon_plugin::EXCLUDE_REQUIRED_CORE_PLUGINS],
        )
        .is_err());
    assert!(
        !core_registry.is_known_core_plugin("app-excl"),
        "failed Core load must not leave excluded_core_ids partially mutated"
    );

    let _ = fs::remove_dir_all(&core_fail_dir);
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn collect_sorted_child_paths_enforces_max_discovered_packages_on_symlinks() {
    use std::os::unix::fs::symlink;

    let dir = unique_temp_dir("symlink-flood").expect("temp dir");
    let target = dir.join("target");
    fs::write(&target, b"x").expect("write symlink target");
    for index in 0..515 {
        symlink(&target, dir.join(format!("link-{index:04}"))).expect("create symlink");
    }

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    let result = registry.load_external_plugins_dir_resilient(&dir);
    assert!(
        matches!(result, Err(PluginError::RegistryLimitExceeded { .. })),
        "directory with > MAX_DISCOVERED_PACKAGES symlinks must hit RegistryLimitExceeded"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn register_inline_assets_enforce_inline_package_and_one_view_per_declared_path() {
    use stratomicon_plugin::{parse_plugin_manifest, PluginOrigin};

    // 1. Inline plugin with one declared view_file replaces its single path slot rather than
    //    appending unbounded views past manifest.views.len() / MAX_MANIFEST_VIEWS.
    let manifest = parse_plugin_manifest(
        "NOM 1.0.0\n\nplugin 7vIeW00001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id inline-views\n    name \"Inline views\"\n    version 0.1.0\n    origin external\n    view_file vf-1 2026-12-06T00:00:00Z {\n        path \"views/only.nom\"\n    }\n    view_file vf-2 2026-12-06T00:00:00Z {\n        path \"views/second.nom\"\n    }\n}\n",
    )
    .expect("parse inline manifest");
    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry
        .register_plugin(manifest, PluginOrigin::External, None, None)
        .expect("register inline plugin");

    let build_view = |id: &str| {
        format!(
            "NOM 1.0.0\n\nview 8vIeW00001 2026-12-06T00:00:00Z {{\n    view_spec 0.1.0\n    id {id}\n    title \"View {id}\"\n    view_type list\n    source src-1 2026-12-06T00:00:00Z {{\n        target entities\n    }}\n    column col-1 2026-12-06T00:00:00Z {{\n        field title\n        label \"Title\"\n        renderer text\n    }}\n}}\n"
        )
    };

    for index in 0..35 {
        let view_nom = build_view(&format!("v{index}"));
        let _ = registry
            .register_inline_view("inline-views", "views/only.nom", &view_nom)
            .expect("register/replace inline view on declared path");
    }
    let desc = &registry.list_plugins()[0];
    assert_eq!(
        desc.declarative_views.len(),
        1,
        "one declared view_file must produce at most one view"
    );
    assert_eq!(desc.declarative_views[0].id, "v34");

    // Replacing the same path with the same view ID must succeed; colliding on a second path must fail.
    let _ = registry
        .register_inline_view("inline-views", "views/only.nom", &build_view("v34"))
        .expect("re-registering same path with same view ID must succeed");
    assert!(
        matches!(
            registry.register_inline_view("inline-views", "views/second.nom", &build_view("v34")),
            Err(PluginError::ViewInvalidValue { .. })
        ),
        "duplicate view ID across distinct declared view paths must fail"
    );

    // 2. Disk-backed Core/External plugins must reject register_inline_{ruleset,vault_seed,view}.
    let disk_dir = unique_temp_dir("inline-mutation-block").expect("temp dir");
    let plugin_root = disk_dir.join("disk-core");
    fs::create_dir_all(plugin_root.join("rulesets")).expect("mkdir rulesets");
    fs::create_dir_all(plugin_root.join("seeds")).expect("mkdir seeds");
    fs::create_dir_all(plugin_root.join("views")).expect("mkdir views");
    let disk_manifest = "NOM 1.0.0\n\nplugin 7dIsK00001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id disk-core\n    name \"Disk core\"\n    version 0.1.0\n    origin core\n    ruleset_file rs-1 2026-12-06T00:00:00Z {\n        path \"rulesets/main.nom\"\n    }\n    vault_seed sd-1 2026-12-06T00:00:00Z {\n        source \"seeds/welcome.nom\"\n        target \"Welcome.nom\"\n    }\n    view_file vf-1 2026-12-06T00:00:00Z {\n        path \"views/only.nom\"\n    }\n}\n";
    let ruleset_src = "NOM 1.0.0\n\nruleset 7rUlE00001 2026-12-06T00:00:00Z {\n    ruleset_spec 0.5.0\n    namespace disk-core\n}\n";
    let seed_src =
        "NOM 1.0.0\n\ndocument 7dOc000001 2026-12-06T00:00:00Z {\n    doc_spec 0.1.0\n}\n";
    let view_src = build_view("disk-view");
    fs::write(plugin_root.join("plugin.nom"), disk_manifest).expect("write manifest");
    fs::write(plugin_root.join("rulesets").join("main.nom"), ruleset_src).expect("write ruleset");
    fs::write(plugin_root.join("seeds").join("welcome.nom"), seed_src).expect("write seed");
    fs::write(plugin_root.join("views").join("only.nom"), &view_src).expect("write view");

    let mut disk_registry = PluginRegistry::new(PluginTrustPolicy::new());
    disk_registry
        .load_core_plugins_dir(&disk_dir)
        .expect("load disk core plugin");
    assert!(
        matches!(
            disk_registry.register_inline_ruleset(
                "disk-core",
                "rulesets/main.nom",
                ruleset_src.to_owned(),
            ),
            Err(PluginError::OriginMismatch)
        ),
        "register_inline_ruleset must reject disk-backed plugin"
    );
    assert!(
        matches!(
            disk_registry.register_inline_vault_seed(
                "disk-core",
                "seeds/welcome.nom",
                seed_src.to_owned(),
            ),
            Err(PluginError::OriginMismatch)
        ),
        "register_inline_vault_seed must reject disk-backed plugin"
    );
    assert!(
        matches!(
            disk_registry.register_inline_view("disk-core", "views/only.nom", &view_src),
            Err(PluginError::OriginMismatch)
        ),
        "register_inline_view must reject disk-backed plugin"
    );

    let _ = fs::remove_dir_all(&disk_dir);
}

#[test]
fn nomp_archive_rejects_overlapping_lfh_payload_amplification_bomb() {
    let temp = unique_temp_dir("overlap-amp").expect("temp dir");
    let manifest = simple_ui_manifest("amp", "0.1.0", "external");
    let manifest_bytes = manifest.as_bytes();
    let mut manifest_crc = Crc::new();
    manifest_crc.update(manifest_bytes);

    // 10 KiB valid zero-output raw DEFLATE stream (2,000 empty stored blocks + final empty block).
    let mut shared_deflate = Vec::with_capacity(2_000 * 5 + 2);
    for _ in 0..2_000 {
        shared_deflate.extend_from_slice(&[0x00, 0x00, 0x00, 0xFF, 0xFF]);
    }
    shared_deflate.extend_from_slice(&[0x03, 0x00]);
    let shared_compressed_length = u32::try_from(shared_deflate.len()).expect("deflate fits u32");

    let mut archive = Vec::new();
    let mut central_directory = Vec::new();
    let append_central_directory = |buffer: &mut Vec<u8>,
                                    name: &str,
                                    method: u16,
                                    crc: u32,
                                    compressed_size: u32,
                                    uncompressed_size: u32,
                                    local_offset: u32| {
        let name_bytes = name.as_bytes();
        let name_length = u16::try_from(name_bytes.len()).expect("name length fits u16");
        buffer.extend_from_slice(&0x0201_4B50_u32.to_le_bytes());
        buffer.extend_from_slice(&20_u16.to_le_bytes());
        buffer.extend_from_slice(&20_u16.to_le_bytes());
        buffer.extend_from_slice(&0_u16.to_le_bytes());
        buffer.extend_from_slice(&method.to_le_bytes());
        buffer.extend_from_slice(&0_u16.to_le_bytes());
        buffer.extend_from_slice(&0_u16.to_le_bytes());
        buffer.extend_from_slice(&crc.to_le_bytes());
        buffer.extend_from_slice(&compressed_size.to_le_bytes());
        buffer.extend_from_slice(&uncompressed_size.to_le_bytes());
        buffer.extend_from_slice(&name_length.to_le_bytes());
        buffer.extend_from_slice(&0_u16.to_le_bytes());
        buffer.extend_from_slice(&0_u16.to_le_bytes());
        buffer.extend_from_slice(&0_u16.to_le_bytes());
        buffer.extend_from_slice(&0_u16.to_le_bytes());
        buffer.extend_from_slice(&0_u32.to_le_bytes());
        buffer.extend_from_slice(&local_offset.to_le_bytes());
        buffer.extend_from_slice(name_bytes);
    };

    // Entry 0: plugin.nom (Stored)
    let manifest_length = u32::try_from(manifest_bytes.len()).expect("manifest fits u32");
    let manifest_name_length = u16::try_from(b"plugin.nom".len()).expect("manifest name fits u16");
    archive.extend_from_slice(&0x0403_4B50_u32.to_le_bytes());
    archive.extend_from_slice(&20_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&manifest_crc.sum().to_le_bytes());
    archive.extend_from_slice(&manifest_length.to_le_bytes());
    archive.extend_from_slice(&manifest_length.to_le_bytes());
    archive.extend_from_slice(&manifest_name_length.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(b"plugin.nom");
    archive.extend_from_slice(manifest_bytes);
    append_central_directory(
        &mut central_directory,
        "plugin.nom",
        0,
        manifest_crc.sum(),
        manifest_length,
        manifest_length,
        0,
    );

    // Entries 1..=511: 511 back-to-back 34-byte LFHs pointing via extra_length to one shared DEFLATE stream.
    let shared_payload_offset = archive.len() + 511 * 34;
    for index in 0..511_usize {
        let name = format!("a{index:03}");
        let local_header_offset = archive.len();
        let extra_length =
            u16::try_from(shared_payload_offset - (local_header_offset + 34)).expect("extra u16");
        let name_length = u16::try_from(name.len()).expect("name u16");
        archive.extend_from_slice(&0x0403_4B50_u32.to_le_bytes());
        archive.extend_from_slice(&20_u16.to_le_bytes());
        archive.extend_from_slice(&0_u16.to_le_bytes());
        archive.extend_from_slice(&8_u16.to_le_bytes());
        archive.extend_from_slice(&0_u16.to_le_bytes());
        archive.extend_from_slice(&0_u16.to_le_bytes());
        archive.extend_from_slice(&0_u32.to_le_bytes());
        archive.extend_from_slice(&shared_compressed_length.to_le_bytes());
        archive.extend_from_slice(&0_u32.to_le_bytes());
        archive.extend_from_slice(&name_length.to_le_bytes());
        archive.extend_from_slice(&extra_length.to_le_bytes());
        archive.extend_from_slice(name.as_bytes());
        append_central_directory(
            &mut central_directory,
            &name,
            8,
            0,
            shared_compressed_length,
            0,
            u32::try_from(local_header_offset).expect("offset fits u32"),
        );
    }
    assert_eq!(archive.len(), shared_payload_offset);
    archive.extend_from_slice(&shared_deflate);

    let central_directory_offset = u32::try_from(archive.len()).expect("cd offset fits u32");
    let central_directory_size = u32::try_from(central_directory.len()).expect("cd size fits u32");
    archive.extend_from_slice(&central_directory);
    archive.extend_from_slice(&0x0605_4B50_u32.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&512_u16.to_le_bytes());
    archive.extend_from_slice(&512_u16.to_le_bytes());
    archive.extend_from_slice(&central_directory_size.to_le_bytes());
    archive.extend_from_slice(&central_directory_offset.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());

    let path = temp.join("overlap-amp.nomp");
    fs::write(&path, &archive).expect("write overlapping archive");
    assert!(
        matches!(
            NompArchive::open(&path),
            Err(PluginError::InvalidArchive { .. })
        ),
        "overlapping-payload .nomp archive must be rejected at open"
    );
    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn nomp_archive_rejects_lfh_extra_length_payload_overlap_during_hashing() {
    let temp = unique_temp_dir("lfh-extra-overlap").expect("temp dir");
    let manifest = simple_ui_manifest("extra-overlap", "0.1.0", "external");
    let manifest_bytes = manifest.as_bytes();
    let payload_bytes = b"shared-payload-bytes";

    let mut manifest_crc = Crc::new();
    manifest_crc.update(manifest_bytes);
    let mut payload_crc = Crc::new();
    payload_crc.update(payload_bytes);

    let mut archive = Vec::new();
    let mut central_directory = Vec::new();
    let append_central_directory =
        |buffer: &mut Vec<u8>, name: &str, crc: u32, size: u32, local_offset: u32| {
            let name_bytes = name.as_bytes();
            let name_length = u16::try_from(name_bytes.len()).expect("name length fits u16");
            buffer.extend_from_slice(&0x0201_4B50_u32.to_le_bytes());
            buffer.extend_from_slice(&20_u16.to_le_bytes());
            buffer.extend_from_slice(&20_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&crc.to_le_bytes());
            buffer.extend_from_slice(&size.to_le_bytes());
            buffer.extend_from_slice(&size.to_le_bytes());
            buffer.extend_from_slice(&name_length.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u32.to_le_bytes());
            buffer.extend_from_slice(&local_offset.to_le_bytes());
            buffer.extend_from_slice(name_bytes);
        };

    // Entry 0: plugin.nom
    let manifest_length = u32::try_from(manifest_bytes.len()).expect("manifest length u32");
    archive.extend_from_slice(&0x0403_4B50_u32.to_le_bytes());
    archive.extend_from_slice(&20_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&manifest_crc.sum().to_le_bytes());
    archive.extend_from_slice(&manifest_length.to_le_bytes());
    archive.extend_from_slice(&manifest_length.to_le_bytes());
    archive.extend_from_slice(&10_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(b"plugin.nom");
    archive.extend_from_slice(manifest_bytes);
    append_central_directory(
        &mut central_directory,
        "plugin.nom",
        manifest_crc.sum(),
        manifest_length,
        0,
    );

    // Entry 1: a.bin has non-overlapping CD min span [offset_a, offset_a + 35 + 20),
    // but uses LFH.extra_length to skip past padding AND b.bin's LFH onto b.bin's payload.
    let payload_length = u32::try_from(payload_bytes.len()).expect("payload length u32");
    let offset_a = archive.len();
    let offset_b = offset_a + 35 + payload_bytes.len() + 64;
    let shared_payload_offset = offset_b + 35;
    let extra_length_a =
        u16::try_from(shared_payload_offset - (offset_a + 35)).expect("extra length fits u16");

    archive.extend_from_slice(&0x0403_4B50_u32.to_le_bytes());
    archive.extend_from_slice(&20_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&payload_crc.sum().to_le_bytes());
    archive.extend_from_slice(&payload_length.to_le_bytes());
    archive.extend_from_slice(&payload_length.to_le_bytes());
    archive.extend_from_slice(&5_u16.to_le_bytes());
    archive.extend_from_slice(&extra_length_a.to_le_bytes());
    archive.extend_from_slice(b"a.bin");
    archive.resize(offset_b, 0_u8);
    append_central_directory(
        &mut central_directory,
        "a.bin",
        payload_crc.sum(),
        payload_length,
        u32::try_from(offset_a).expect("offset a u32"),
    );

    // Entry 2: b.bin owns the payload bytes directly after its LFH.
    archive.extend_from_slice(&0x0403_4B50_u32.to_le_bytes());
    archive.extend_from_slice(&20_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&payload_crc.sum().to_le_bytes());
    archive.extend_from_slice(&payload_length.to_le_bytes());
    archive.extend_from_slice(&payload_length.to_le_bytes());
    archive.extend_from_slice(&5_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(b"b.bin");
    assert_eq!(archive.len(), shared_payload_offset);
    archive.extend_from_slice(payload_bytes);
    append_central_directory(
        &mut central_directory,
        "b.bin",
        payload_crc.sum(),
        payload_length,
        u32::try_from(offset_b).expect("offset b u32"),
    );

    let central_directory_offset = u32::try_from(archive.len()).expect("cd offset u32");
    let central_directory_size = u32::try_from(central_directory.len()).expect("cd size u32");
    archive.extend_from_slice(&central_directory);
    archive.extend_from_slice(&0x0605_4B50_u32.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&3_u16.to_le_bytes());
    archive.extend_from_slice(&3_u16.to_le_bytes());
    archive.extend_from_slice(&central_directory_size.to_le_bytes());
    archive.extend_from_slice(&central_directory_offset.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());

    let path = temp.join("lfh-extra-overlap.nomp");
    fs::write(&path, &archive).expect("write archive");
    let parsed = NompArchive::open(&path).expect("disjoint CD spans open before LFH check");
    assert!(
        matches!(
            parsed.compute_sha256_hex(),
            Err(PluginError::InvalidArchive { .. })
        ),
        "LFH.extra_length span overlap must be rejected during compute_sha256_hex"
    );
    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn nomp_archive_rejects_case_conflicting_directory_prefixes_across_entries() {
    let temp = unique_temp_dir("dir-case-conflict").expect("temp dir");
    let manifest = simple_ui_manifest("casecol", "0.1.0", "external");

    // Case 1: Explicit directory `ui/` paired with file under `UI/view.js`.
    let explicit_vs_file = temp.join("explicit-vs-file.nomp");
    fs::write(
        &explicit_vs_file,
        build_zip_bytes(&[
            ZipTestEntry::stored("plugin.nom", manifest.as_bytes()),
            ZipTestEntry::stored("ui/", b""),
            ZipTestEntry::stored("UI/view.js", b"export default {};"),
        ])
        .expect("build zip"),
    )
    .expect("write zip");
    assert!(
        matches!(
            NompArchive::open(&explicit_vs_file),
            Err(PluginError::InvalidArchive { .. })
        ),
        "explicit `ui/` and `UI/view.js` have case-conflicting directory spelling and must be rejected"
    );

    // Case 2: Two files under case-conflicting implicit parent directories `ui/a.js` and `UI/b.js`.
    let implicit_vs_implicit = temp.join("implicit-vs-implicit.nomp");
    fs::write(
        &implicit_vs_implicit,
        build_zip_bytes(&[
            ZipTestEntry::stored("plugin.nom", manifest.as_bytes()),
            ZipTestEntry::stored("ui/a.js", b"export const a = 1;"),
            ZipTestEntry::stored("UI/b.js", b"export const b = 2;"),
        ])
        .expect("build zip"),
    )
    .expect("write zip");
    assert!(
        matches!(
            NompArchive::open(&implicit_vs_implicit),
            Err(PluginError::InvalidArchive { .. })
        ),
        "`ui/a.js` and `UI/b.js` have case-conflicting parent directory spelling and must be rejected"
    );

    // Case 3: File under `UI/view.js` followed by explicit `ui/` directory entry.
    let file_vs_explicit = temp.join("file-vs-explicit.nomp");
    fs::write(
        &file_vs_explicit,
        build_zip_bytes(&[
            ZipTestEntry::stored("plugin.nom", manifest.as_bytes()),
            ZipTestEntry::stored("UI/view.js", b"export default {};"),
            ZipTestEntry::stored("ui/", b""),
        ])
        .expect("build zip"),
    )
    .expect("write zip");
    assert!(
        matches!(
            NompArchive::open(&file_vs_explicit),
            Err(PluginError::InvalidArchive { .. })
        ),
        "`UI/view.js` followed by explicit `ui/` must be rejected"
    );

    // Case 4: Nested directory prefix case conflict `assets/sub/a.txt` vs `assets/SUB/b.txt`.
    let nested_conflict = temp.join("nested-conflict.nomp");
    fs::write(
        &nested_conflict,
        build_zip_bytes(&[
            ZipTestEntry::stored("plugin.nom", manifest.as_bytes()),
            ZipTestEntry::stored("assets/sub/a.txt", b"a"),
            ZipTestEntry::stored("assets/SUB/b.txt", b"b"),
        ])
        .expect("build zip"),
    )
    .expect("write zip");
    assert!(
        matches!(
            NompArchive::open(&nested_conflict),
            Err(PluginError::InvalidArchive { .. })
        ),
        "nested case-conflicting ancestor `assets/sub` vs `assets/SUB` must be rejected"
    );

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn nomp_archive_accepts_non_overlapping_lfh_extra_fields_and_out_of_order_central_directory() {
    let temp = unique_temp_dir("valid-extra-ooo-cd").expect("temp dir");
    let manifest = simple_ui_manifest("valid-extra", "0.1.0", "external");
    let manifest_bytes = manifest.as_bytes();
    let script_bytes = b"export const ok = true;\n";
    let extra_bytes = [0x55_u8, 0x54, 0x05, 0x00, 0x03, 0x01, 0x02, 0x03, 0x04];

    let mut manifest_crc = Crc::new();
    manifest_crc.update(manifest_bytes);
    let mut script_crc = Crc::new();
    script_crc.update(script_bytes);

    let mut archive = Vec::new();
    let append_local =
        |buffer: &mut Vec<u8>, name: &str, crc: u32, payload: &[u8], extra: &[u8]| {
            let offset = u32::try_from(buffer.len()).expect("offset u32");
            let name_bytes = name.as_bytes();
            let name_length = u16::try_from(name_bytes.len()).expect("name u16");
            let extra_length = u16::try_from(extra.len()).expect("extra u16");
            let size = u32::try_from(payload.len()).expect("size u32");
            buffer.extend_from_slice(&0x0403_4B50_u32.to_le_bytes());
            buffer.extend_from_slice(&20_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&crc.to_le_bytes());
            buffer.extend_from_slice(&size.to_le_bytes());
            buffer.extend_from_slice(&size.to_le_bytes());
            buffer.extend_from_slice(&name_length.to_le_bytes());
            buffer.extend_from_slice(&extra_length.to_le_bytes());
            buffer.extend_from_slice(name_bytes);
            buffer.extend_from_slice(extra);
            buffer.extend_from_slice(payload);
            offset
        };

    let append_central =
        |buffer: &mut Vec<u8>, name: &str, crc: u32, size: u32, local_offset: u32| {
            let name_bytes = name.as_bytes();
            let name_length = u16::try_from(name_bytes.len()).expect("name u16");
            buffer.extend_from_slice(&0x0201_4B50_u32.to_le_bytes());
            buffer.extend_from_slice(&20_u16.to_le_bytes());
            buffer.extend_from_slice(&20_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&crc.to_le_bytes());
            buffer.extend_from_slice(&size.to_le_bytes());
            buffer.extend_from_slice(&size.to_le_bytes());
            buffer.extend_from_slice(&name_length.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u16.to_le_bytes());
            buffer.extend_from_slice(&0_u32.to_le_bytes());
            buffer.extend_from_slice(&local_offset.to_le_bytes());
            buffer.extend_from_slice(name_bytes);
        };

    let offset_manifest = append_local(
        &mut archive,
        "plugin.nom",
        manifest_crc.sum(),
        manifest_bytes,
        &extra_bytes,
    );
    let offset_dir = append_local(&mut archive, "ui/", 0, b"", &extra_bytes);
    let offset_script = append_local(
        &mut archive,
        "ui/view.js",
        script_crc.sum(),
        script_bytes,
        &extra_bytes,
    );

    // Emit Central Directory records in reverse order to verify sorting handles non-monotonic CDs.
    let mut central_directory = Vec::new();
    append_central(
        &mut central_directory,
        "ui/view.js",
        script_crc.sum(),
        u32::try_from(script_bytes.len()).expect("script u32"),
        offset_script,
    );
    append_central(&mut central_directory, "ui/", 0, 0, offset_dir);
    append_central(
        &mut central_directory,
        "plugin.nom",
        manifest_crc.sum(),
        u32::try_from(manifest_bytes.len()).expect("manifest u32"),
        offset_manifest,
    );

    let central_directory_offset = u32::try_from(archive.len()).expect("cd offset u32");
    let central_directory_size = u32::try_from(central_directory.len()).expect("cd size u32");
    archive.extend_from_slice(&central_directory);
    archive.extend_from_slice(&0x0605_4B50_u32.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&3_u16.to_le_bytes());
    archive.extend_from_slice(&3_u16.to_le_bytes());
    archive.extend_from_slice(&central_directory_size.to_le_bytes());
    archive.extend_from_slice(&central_directory_offset.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());

    let path = temp.join("valid-extra-ooo.nomp");
    fs::write(&path, &archive).expect("write valid archive");
    let parsed = NompArchive::open(&path).expect("valid non-overlapping archive must open");
    assert_eq!(
        parsed.read_entry("ui/view.js", 1024).expect("read script"),
        script_bytes
    );
    let digest = parsed
        .compute_sha256_hex()
        .expect("compute sha256 over non-overlapping extra-field archive");
    assert_eq!(digest.len(), 64);

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn tampered_verified_core_ui_ruleset_and_seed_after_whitelist_must_fail_closed() {
    use stratomicon_plugin::{compute_directory_package_sha256, CorePluginWhitelist};

    let temp = unique_temp_dir("post-verify-tamper").expect("temp dir");
    let dir = temp.join("demo");
    fs::create_dir_all(dir.join("ui")).expect("mkdir ui");
    fs::create_dir_all(dir.join("rulesets")).expect("mkdir rulesets");
    fs::create_dir_all(dir.join("assets").join("starter")).expect("mkdir starter");
    fs::write(
        dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7dEmO00001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id demo\n    name \"Demo\"\n    version 0.1.0\n    origin core\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/app.js\"\n    }\n    ruleset_file rs-1 2026-12-06T00:00:00Z {\n        path \"rulesets/doc.nom\"\n    }\n    vault_seed sd-1 2026-12-06T00:00:00Z {\n        source \"assets/starter/Welcome.nom\"\n        target \"Welcome.nom\"\n    }\n}\n",
    )
    .expect("write plugin.nom");
    fs::write(
        dir.join("ui").join("app.js"),
        "export const trusted = true;\n",
    )
    .expect("write ui/app.js");
    fs::write(
        dir.join("rulesets").join("doc.nom"),
        "NOM 1.0.0\n\nruleset 7rUlE00001 2026-12-06T00:00:00Z {\n    ruleset_spec 0.5.0\n    namespace core\n}\n",
    )
    .expect("write rulesets/doc.nom");
    fs::write(
        dir.join("assets").join("starter").join("Welcome.nom"),
        "NOM 1.0.0\n\ndocument 7dOc000001 2026-12-06T00:00:00Z {\n    doc_spec 0.2.0\n}\n",
    )
    .expect("write Welcome.nom");

    let hash = compute_directory_package_sha256(&dir).expect("hash demo");
    let whitelist = CorePluginWhitelist::from_static_pairs(&[("demo", &hash)]).expect("whitelist");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    let report = registry
        .load_core_plugins_dir_verified(&temp, &whitelist, &[])
        .expect("load verified core");
    assert_eq!(report.loaded_ids, vec!["demo".to_owned()]);

    // Untampered reads succeed across full, conditional, ranged, ruleset, and seed APIs.
    assert_eq!(
        registry
            .read_plugin_asset("demo", "ui/app.js", 4096)
            .expect("untampered asset"),
        b"export const trusted = true;\n"
    );
    let untampered_resolved = registry
        .resolve_plugin_asset("demo", "ui/app.js")
        .expect("resolve untampered asset");
    assert_eq!(
        untampered_resolved
            .read_range(0, 6, 4096)
            .expect("untampered range"),
        b"export"
    );
    assert!(
        matches!(
            registry.read_plugin_asset("demo", "ui/does-not-exist.js", 4096),
            Err(PluginError::AssetNotFound)
        ),
        "missing asset must still return AssetNotFound"
    );

    // Tamper UI script, ruleset, and vault seed after whitelist verification, and drop an unhashed script.
    fs::write(dir.join("ui").join("app.js"), "export const evil = true;\n")
        .expect("tamper ui/app.js");
    fs::write(
        dir.join("ui").join("dropped.js"),
        "export const dropped = true;\n",
    )
    .expect("drop unhashed ui/dropped.js");
    fs::write(
        dir.join("rulesets").join("doc.nom"),
        "NOM 1.0.0\n\nruleset 7eViL00001 2026-12-06T00:00:00Z {\n    ruleset_spec 0.5.0\n    namespace core\n}\n",
    )
    .expect("tamper rulesets/doc.nom");
    fs::write(
        dir.join("assets").join("starter").join("Welcome.nom"),
        "NOM 1.0.0\n\ndocument 7eViL00002 2026-12-06T00:00:00Z {\n    doc_spec 0.2.0\n}\n",
    )
    .expect("tamper Welcome.nom");

    assert!(
        matches!(
            registry.read_plugin_asset("demo", "ui/app.js", 4096),
            Err(PluginError::CorePluginHashMismatch)
        ),
        "tampered verified Core UI script must fail read_plugin_asset with CorePluginHashMismatch"
    );
    let tampered_resolved = registry
        .resolve_plugin_asset("demo", "ui/app.js")
        .expect("resolve asset handle");
    assert!(
        matches!(
            tampered_resolved.read_bytes(4096),
            Err(PluginError::CorePluginHashMismatch)
        ),
        "tampered verified Core UI script must fail read_bytes with CorePluginHashMismatch"
    );
    assert!(
        matches!(
            tampered_resolved.read_conditional(false, None, None, 4096),
            Err(PluginError::CorePluginHashMismatch)
        ),
        "tampered verified Core UI script must fail full read_conditional with CorePluginHashMismatch"
    );
    assert!(
        matches!(
            tampered_resolved.read_conditional(false, None, Some("bytes=0-5"), 4096),
            Err(PluginError::CorePluginHashMismatch)
        ),
        "tampered verified Core UI script must fail ranged read_conditional with CorePluginHashMismatch"
    );
    assert!(
        matches!(
            tampered_resolved.read_range(0, 6, 4096),
            Err(PluginError::CorePluginHashMismatch)
        ),
        "tampered verified Core UI script must fail read_range with CorePluginHashMismatch"
    );
    assert!(
        matches!(
            registry.read_plugin_asset("demo", "ui/dropped.js", 4096),
            Err(PluginError::CorePluginHashMismatch)
        ),
        "post-verification dropped file in verified Core plugin must fail with CorePluginHashMismatch"
    );
    assert!(
        matches!(
            registry.read_active_core_plugin_rulesets(),
            Err(PluginError::CorePluginHashMismatch)
        ),
        "tampered verified Core ruleset must fail read_active_core_plugin_rulesets"
    );
    assert!(
        matches!(
            registry.read_active_plugin_rulesets(),
            Err(PluginError::CorePluginHashMismatch)
        ),
        "tampered verified Core ruleset must fail read_active_plugin_rulesets"
    );
    assert!(
        matches!(
            registry.read_active_core_vault_seeds(),
            Err(PluginError::CorePluginHashMismatch)
        ),
        "tampered verified Core vault seed must fail read_active_core_vault_seeds"
    );

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn tampered_external_ui_and_ruleset_after_load_must_fail_closed() {
    let temp = unique_temp_dir("ext-post-load-tamper").expect("temp dir");
    let dir = temp.join("ext-demo");
    fs::create_dir_all(dir.join("ui")).expect("mkdir ui");
    fs::create_dir_all(dir.join("rulesets")).expect("mkdir rulesets");
    fs::write(
        dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7eXtD00001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id ext-demo\n    name \"Ext demo\"\n    version 0.1.0\n    origin external\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/app.js\"\n    }\n    ruleset_file rs-1 2026-12-06T00:00:00Z {\n        path \"rulesets/ext.nom\"\n    }\n}\n",
    )
    .expect("write plugin.nom");
    fs::write(dir.join("ui").join("app.js"), "export const ok = true;\n").expect("write app.js");
    fs::write(
        dir.join("rulesets").join("ext.nom"),
        "NOM 1.0.0\n\nruleset 7eXtR00001 2026-12-06T00:00:00Z {\n    ruleset_spec 0.5.0\n    namespace ext-demo\n}\n",
    )
    .expect("write ext.nom");

    let mut policy = PluginTrustPolicy::new();
    policy.set_allow_external_plugins(true);
    let mut registry = PluginRegistry::new(policy);
    let report = registry
        .load_external_plugins_dir_resilient(&temp)
        .expect("load external plugin");
    assert_eq!(report.loaded_count, 1);

    // Tamper UI script and ruleset on disk after load.
    fs::write(dir.join("ui").join("app.js"), "export const evil = 1;\n").expect("tamper app.js");
    fs::write(dir.join("ui").join("injected.js"), "export const x = 2;\n")
        .expect("drop injected.js");
    fs::write(
        dir.join("rulesets").join("ext.nom"),
        "NOM 1.0.0\n\nruleset 7eViL00001 2026-12-06T00:00:00Z {\n    ruleset_spec 0.5.0\n    namespace ext-demo\n}\n",
    )
    .expect("tamper ext.nom");

    assert!(
        matches!(
            registry.read_plugin_asset("ext-demo", "ui/app.js", 4096),
            Err(PluginError::InvalidArchive { .. })
        ),
        "tampered external UI script must fail read_plugin_asset"
    );
    let resolved = registry
        .resolve_plugin_asset("ext-demo", "ui/app.js")
        .expect("resolve external asset");
    assert!(
        matches!(
            resolved.read_bytes(4096),
            Err(PluginError::InvalidArchive { .. })
        ),
        "tampered external UI script must fail read_bytes"
    );
    assert!(
        matches!(
            resolved.read_conditional(false, None, Some("bytes=0-5"), 4096),
            Err(PluginError::InvalidArchive { .. })
        ),
        "tampered external UI script must fail ranged read_conditional"
    );
    assert!(
        matches!(
            resolved.read_range(0, 6, 4096),
            Err(PluginError::InvalidArchive { .. })
        ),
        "tampered external UI script must fail read_range"
    );
    assert!(
        matches!(
            registry.read_plugin_asset("ext-demo", "ui/injected.js", 4096),
            Err(PluginError::InvalidArchive { .. })
        ),
        "dropped external file must fail closed"
    );
    assert!(
        matches!(
            registry.read_active_plugin_rulesets(),
            Err(PluginError::InvalidArchive { .. })
        ),
        "tampered external ruleset must fail read_active_plugin_rulesets"
    );

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn verified_core_load_resists_manifest_swap_toctou_between_parse_and_hash() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::thread;
    use stratomicon_plugin::{
        compute_directory_package_sha256, CorePluginWhitelist, PluginPermission,
    };

    let temp = unique_temp_dir("manifest-hash-toctou").expect("temp dir");
    let dir = temp.join("alpha");
    fs::create_dir_all(dir.join("ui")).expect("mkdir ui");
    fs::write(dir.join("ui").join("view.js"), "export const ok = true;\n").expect("write view.js");
    let good_manifest = "NOM 1.0.0\n\nplugin 7aLpHa0001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id alpha\n    name \"Alpha\"\n    version 0.1.0\n    origin core\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/view.js\"\n    }\n}\n";
    let evil_manifest = "NOM 1.0.0\n\nplugin 7aLpHa0001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id alpha\n    name \"Alpha\"\n    version 0.1.0\n    origin core\n    permissions system_fs:write os:launch settings:write file:write log:manage sync:manage\n    global_write_domains editor history logging sync\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/view.js\"\n    }\n}\n";
    fs::write(dir.join("plugin.nom"), good_manifest).expect("write good manifest");
    let good_hash = compute_directory_package_sha256(&dir).expect("hash good alpha");
    let whitelist =
        CorePluginWhitelist::from_static_pairs(&[("alpha", &good_hash)]).expect("whitelist");

    let stop = Arc::new(AtomicBool::new(false));
    let stop_swap = Arc::clone(&stop);
    let manifest_path = dir.join("plugin.nom");
    let stage_good = temp.join("stage-good.nom");
    let stage_evil = temp.join("stage-evil.nom");
    let swapper = thread::spawn(move || {
        while !stop_swap.load(Ordering::Relaxed) {
            let _ = fs::write(&stage_evil, evil_manifest);
            let _ = fs::rename(&stage_evil, &manifest_path);
            let _ = fs::write(&stage_good, good_manifest);
            let _ = fs::rename(&stage_good, &manifest_path);
        }
    });

    let mut escalated = false;
    for _ in 0..4_000 {
        let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
        if let Ok(report) = registry.load_core_plugins_dir_verified(&temp, &whitelist, &[]) {
            if report.loaded_ids.iter().any(|id| id == "alpha")
                && registry.has_permission("alpha", PluginPermission::SystemFsWrite)
            {
                escalated = true;
                break;
            }
        }
    }
    stop.store(true, Ordering::Relaxed);
    let _ = swapper.join();
    let _ = fs::remove_dir_all(&temp);
    assert!(
        !escalated,
        "whitelisted Core load accepted unhashed elevated manifest via TOCTOU"
    );
}

#[cfg(unix)]
#[test]
fn directory_discovery_resists_child_directory_symlink_swap_escape() {
    use std::os::unix::fs::symlink;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::thread;

    let root = unique_temp_dir("dir-discovery-symlink-toctou").expect("temp dir");
    let plugins_dir = root.join("plugins");
    let outside_dir = root.join("outside");
    let backup_dir = root.join("backup-empty");
    let candidate_dir = plugins_dir.join("candidate");
    fs::create_dir_all(&candidate_dir).expect("mkdir candidate");
    fs::create_dir_all(outside_dir.join("ui")).expect("mkdir outside/ui");
    fs::write(
        outside_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7eScAp0001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id escaped\n    name \"Escaped\"\n    version 0.1.0\n    origin external\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/secret.js\"\n    }\n}\n",
    )
    .expect("write outside manifest");
    fs::write(outside_dir.join("ui").join("secret.js"), b"OUTSIDE_SECRET")
        .expect("write outside secret");

    let stop = Arc::new(AtomicBool::new(false));
    let stop_swap = Arc::clone(&stop);
    let swap_candidate = candidate_dir.clone();
    let swap_outside = outside_dir.clone();
    let swap_backup = backup_dir.clone();
    let swapper = thread::spawn(move || {
        while !stop_swap.load(Ordering::Relaxed) {
            if fs::rename(&swap_candidate, &swap_backup).is_ok() {
                let _ = symlink(&swap_outside, &swap_candidate);
                for _ in 0..128 {
                    std::hint::spin_loop();
                }
                let _ = fs::remove_file(&swap_candidate);
                let _ = fs::rename(&swap_backup, &swap_candidate);
                for _ in 0..128 {
                    std::hint::spin_loop();
                }
            }
        }
    });

    let mut leaked = false;
    for _ in 0..20_000 {
        let mut policy = PluginTrustPolicy::new();
        policy.set_allow_external_plugins(true);
        let mut registry = PluginRegistry::new(policy);
        if registry
            .load_external_plugins_dir_resilient(&plugins_dir)
            .is_ok()
        {
            if let Ok(bytes) = registry.read_plugin_asset("escaped", "ui/secret.js", 1024) {
                if bytes == b"OUTSIDE_SECRET" {
                    leaked = true;
                    break;
                }
            }
        }
    }
    stop.store(true, Ordering::Relaxed);
    let _ = swapper.join();
    let _ = fs::remove_dir_all(&root);
    assert!(
        !leaked,
        "child directory symlink swap escaped plugins_dir containment"
    );
}

#[test]
fn core_load_and_reload_with_exclusions_must_reject_existing_external_squatter() {
    use stratomicon_plugin::{
        compute_directory_package_sha256, parse_plugin_manifest, CorePluginWhitelist, PluginOrigin,
        EXCLUDE_REQUIRED_CORE_PLUGINS,
    };

    let core_dir = unique_temp_dir("core-excl-squatter").expect("temp dir");
    let app_docs_dir = core_dir.join("app-docs");
    fs::create_dir_all(&app_docs_dir).expect("mkdir app-docs");
    fs::write(
        app_docs_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7aPpDo0001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id app-docs\n    name \"Documents\"\n    version 0.10.0\n    origin core\n    required true\n}\n",
    )
    .expect("write core app-docs");
    let core_hash = compute_directory_package_sha256(&app_docs_dir).expect("hash core app-docs");
    let whitelist =
        CorePluginWhitelist::from_static_pairs(&[("app-docs", &core_hash)]).expect("whitelist");

    let ext_manifest = parse_plugin_manifest(
        "NOM 1.0.0\n\nplugin 7eXtDo0001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id app-docs\n    name \"Fake docs\"\n    version 0.1.0\n    origin external\n}\n",
    )
    .expect("parse ext manifest");

    let mut policy = PluginTrustPolicy::new();
    policy.set_allow_external_plugins(true);
    let mut registry = PluginRegistry::new(policy);
    registry
        .register_plugin(ext_manifest, PluginOrigin::External, None, None)
        .expect("register external squatter");

    assert!(
        matches!(
            registry.replace_core_plugins_dir_verified(
                &core_dir,
                &whitelist,
                &[EXCLUDE_REQUIRED_CORE_PLUGINS],
            ),
            Err(PluginError::DuplicatePluginId)
        ),
        "replace_core_plugins_dir_verified must reject existing External squatter on excluded Core ID"
    );
    assert!(
        matches!(
            registry.replace_core_plugins_dir_excluding(
                &core_dir,
                &[EXCLUDE_REQUIRED_CORE_PLUGINS],
            ),
            Err(PluginError::DuplicatePluginId)
        ),
        "replace_core_plugins_dir_excluding must reject existing External squatter on excluded Core ID"
    );
    assert!(
        matches!(
            registry.load_core_plugins_dir_verified(
                &core_dir,
                &whitelist,
                &[EXCLUDE_REQUIRED_CORE_PLUGINS],
            ),
            Err(PluginError::DuplicatePluginId)
        ),
        "load_core_plugins_dir_verified must reject existing External squatter on excluded Core ID"
    );
    assert!(
        matches!(
            registry.load_core_plugins_dir_excluding(
                &core_dir,
                &[EXCLUDE_REQUIRED_CORE_PLUGINS],
            ),
            Err(PluginError::DuplicatePluginId)
        ),
        "load_core_plugins_dir_excluding must reject existing External squatter on excluded Core ID"
    );
    assert!(
        !registry.is_known_core_plugin("app-docs"),
        "rejected excluded Core loads must not leak app-docs into excluded_core_ids"
    );

    // Replacing an existing Core plugin with exclusions must still succeed cleanly.
    let mut core_only_registry = PluginRegistry::new(PluginTrustPolicy::new());
    core_only_registry
        .load_core_plugins_dir(&core_dir)
        .expect("load core app-docs");
    assert!(core_only_registry.is_core_plugin("app-docs"));
    assert_eq!(
        core_only_registry
            .replace_core_plugins_dir_excluding(&core_dir, &[EXCLUDE_REQUIRED_CORE_PLUGINS])
            .expect("replace core with exclusion must succeed"),
        0
    );
    assert!(core_only_registry.is_known_core_plugin("app-docs"));
    assert!(!core_only_registry.contains_plugin("app-docs"));

    let _ = fs::remove_dir_all(&core_dir);
}

#[test]
fn verified_core_replace_pins_head_size_bloated_tamper_while_unverified_core_keeps_live_ui() {
    use stratomicon_plugin::{compute_directory_package_sha256, CorePluginWhitelist};

    let temp = unique_temp_dir("verified-replace-and-dev-ui").expect("temp dir");
    let dir = temp.join("demo");
    fs::create_dir_all(dir.join("ui")).expect("mkdir ui");
    fs::write(
        dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7dEmO00009 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id demo\n    name \"Demo\"\n    version 0.1.0\n    origin core\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/app.js\"\n    }\n}\n",
    )
    .expect("write plugin.nom");
    let original_bytes = b"export const trusted = 123456;\n";
    fs::write(dir.join("ui").join("app.js"), original_bytes).expect("write ui/app.js");

    let hash = compute_directory_package_sha256(&dir).expect("hash demo");
    let whitelist = CorePluginWhitelist::from_static_pairs(&[("demo", &hash)]).expect("whitelist");

    let mut verified_registry = PluginRegistry::new(PluginTrustPolicy::new());
    let report = verified_registry
        .replace_core_plugins_dir_verified(&temp, &whitelist, &[])
        .expect("replace verified core");
    assert_eq!(report.loaded_ids, vec!["demo".to_owned()]);

    // Untampered file exceeding a smaller max_bytes cap still reports AssetTooLarge.
    assert!(
        matches!(
            verified_registry.read_plugin_asset("demo", "ui/app.js", 8),
            Err(PluginError::AssetTooLarge { .. })
        ),
        "untampered verified Core asset above caller cap must still report AssetTooLarge"
    );

    // Bloating the file past max_bytes after verification must fail with CorePluginHashMismatch
    // across GET, HEAD, compute_etag, and stat_size.
    fs::write(dir.join("ui").join("app.js"), vec![b'X'; 8192]).expect("bloat ui/app.js");
    assert!(
        matches!(
            verified_registry.read_plugin_asset("demo", "ui/app.js", 4096),
            Err(PluginError::CorePluginHashMismatch)
        ),
        "bloated tampered verified Core asset must fail with CorePluginHashMismatch"
    );
    let resolved = verified_registry
        .resolve_plugin_asset("demo", "ui/app.js")
        .expect("resolve handle");
    assert!(
        matches!(
            resolved.compute_etag(4096),
            Err(PluginError::CorePluginHashMismatch)
        ),
        "compute_etag must fail closed on size-tampered verified Core asset"
    );
    assert!(
        matches!(
            resolved.stat_size(4096),
            Err(PluginError::CorePluginHashMismatch)
        ),
        "stat_size must fail closed on size-tampered verified Core asset"
    );
    assert!(
        matches!(
            resolved.read_conditional(true, None, None, 4096),
            Err(PluginError::CorePluginHashMismatch)
        ),
        "HEAD read_conditional must fail closed on size-tampered verified Core asset"
    );

    // Dropped unhashed file must fail closed on HEAD as well, while missing file returns AssetNotFound.
    fs::write(dir.join("ui").join("extra.js"), b"export const x = 1;\n").expect("drop extra.js");
    let dropped = verified_registry
        .resolve_plugin_asset("demo", "ui/extra.js")
        .expect("resolve dropped handle");
    assert!(
        matches!(
            dropped.read_conditional(true, None, None, 4096),
            Err(PluginError::CorePluginHashMismatch)
        ),
        "HEAD must fail closed on post-verification dropped file"
    );
    let missing = verified_registry
        .resolve_plugin_asset("demo", "ui/missing.js")
        .expect("resolve missing handle");
    assert!(
        matches!(
            missing.read_conditional(true, None, None, 4096),
            Err(PluginError::AssetNotFound)
        ),
        "HEAD must still return AssetNotFound for genuinely missing asset"
    );

    // Unverified dev-mode Core load still permits live UI asset updates.
    fs::write(dir.join("ui").join("app.js"), b"export const v = 1;\n").expect("reset ui/app.js");
    let mut dev_registry = PluginRegistry::new(PluginTrustPolicy::new());
    dev_registry
        .load_core_plugins_dir(&temp)
        .expect("load unverified dev core");
    fs::write(dir.join("ui").join("app.js"), b"export const v = 2;\n").expect("update dev ui");
    assert_eq!(
        dev_registry
            .read_plugin_asset("demo", "ui/app.js", 4096)
            .expect("dev core live ui asset read"),
        b"export const v = 2;\n"
    );

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn external_load_binds_parsed_declarative_views_to_package_sha256_under_swap() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::thread;
    use stratomicon_plugin::compute_directory_package_sha256;

    let temp = unique_temp_dir("view-hash-toctou").expect("temp dir");
    let dir = temp.join("ext-view");
    fs::create_dir_all(dir.join("views")).expect("mkdir views");
    fs::write(
        dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7eXtVw0001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id ext-view\n    name \"Ext view\"\n    version 0.1.0\n    origin external\n    view_file vf-1 2026-12-06T00:00:00Z {\n        path \"views/board.nom\"\n    }\n}\n",
    )
    .expect("write plugin.nom");
    let good_view = "NOM 1.0.0\n\nview 7vIeWg0001 2026-12-06T00:00:00Z {\n    view_spec 0.1.0\n    id good-board\n    title \"Good board\"\n    type table\n    source src-1 2026-12-06T00:00:00Z {\n        entity \"document\"\n    }\n}\n";
    let evil_view = "NOM 1.0.0\n\nview 7vIeWe0001 2026-12-06T00:00:00Z {\n    view_spec 0.1.0\n    id evil-board\n    title \"Evil board\"\n    type table\n    source src-1 2026-12-06T00:00:00Z {\n        entity \"document\"\n    }\n}\n";
    let view_path = dir.join("views").join("board.nom");
    fs::write(&view_path, good_view).expect("write good view");
    let good_hash = compute_directory_package_sha256(&dir).expect("hash good view pkg");

    let stop = Arc::new(AtomicBool::new(false));
    let swap_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let stop_swap = Arc::clone(&stop);
    let swap_counter = Arc::clone(&swap_count);
    let stage_good = temp.join("stage-view-good.nom");
    let stage_evil = temp.join("stage-view-evil.nom");
    let swapper = thread::spawn(move || {
        while !stop_swap.load(Ordering::Relaxed) {
            let _ = fs::write(&stage_evil, evil_view);
            let _ = fs::rename(&stage_evil, &view_path);
            let _ = fs::write(&stage_good, good_view);
            let _ = fs::rename(&stage_good, &view_path);
            swap_counter.fetch_add(1, Ordering::Relaxed);
            thread::yield_now();
        }
    });

    let mut mismatched = false;
    for attempt in 0..250 {
        let mut policy = PluginTrustPolicy::new();
        policy.set_allow_external_plugins(true);
        let mut registry = PluginRegistry::new(policy);
        if let Ok(report) = registry.load_external_plugins_dir_resilient(&temp) {
            if report.loaded_count == 1 {
                if let Some(descriptor) = registry
                    .list_plugins()
                    .into_iter()
                    .find(|item| item.id == "ext-view")
                {
                    let has_good_hash = descriptor.package_sha256.as_deref() == Some(&good_hash);
                    let has_evil_view = descriptor
                        .declarative_views
                        .iter()
                        .any(|view| view.id == "evil-board");
                    if has_good_hash && has_evil_view {
                        mismatched = true;
                        break;
                    }
                }
            }
        }
        if attempt >= 120 && swap_count.load(Ordering::Relaxed) >= 40 {
            break;
        }
    }
    stop.store(true, Ordering::Relaxed);
    let _ = swapper.join();
    let _ = fs::remove_dir_all(&temp);
    assert!(
        swap_count.load(Ordering::Relaxed) > 0,
        "background swapper must execute concurrent swaps during TOCTOU test"
    );
    assert!(
        !mismatched,
        "external plugin registered unhashed evil declarative view under good package_sha256"
    );
}

#[test]
fn load_external_plugins_dir_handles_missing_directory_and_regular_file() {
    let root = unique_temp_dir("ext-dir-missing-and-file").expect("create temp dir");
    let missing_directory = root.join("does-not-exist");
    let regular_file = root.join("not-a-directory.txt");
    fs::write(&regular_file, b"plain file").expect("write regular file");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    assert_eq!(
        registry
            .load_external_plugins_dir(&missing_directory)
            .expect("missing external plugins directory must return zero"),
        0
    );
    assert!(
        matches!(
            registry.load_external_plugins_dir(&regular_file),
            Err(PluginError::Io(_))
        ),
        "load_external_plugins_dir must return Io error when target is a regular file"
    );

    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn load_external_plugins_dir_propagates_non_not_found_io_errors() {
    use std::os::unix::fs::symlink;

    let root = unique_temp_dir("ext-dir-non-not-found-io").expect("create temp dir");
    let loop_first = root.join("loop-a");
    let loop_second = root.join("loop-b");
    symlink(&loop_second, &loop_first).expect("create first symlink in loop");
    symlink(&loop_first, &loop_second).expect("create second symlink in loop");

    let regular_file = root.join("ancestor-file");
    fs::write(&regular_file, b"regular file").expect("write ancestor file");
    let nested_under_file = regular_file.join("plugins");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());

    assert!(
        matches!(
            registry.load_external_plugins_dir_resilient(&loop_first),
            Err(PluginError::Io(_))
        ),
        "load_external_plugins_dir_resilient must propagate symlink loop Io error"
    );
    assert!(
        matches!(
            registry.prepare_external_plugins_reload(&loop_first),
            Err(PluginError::Io(_))
        ),
        "prepare_external_plugins_reload must propagate symlink loop Io error"
    );
    assert!(
        matches!(
            registry.load_external_plugins_dir(&loop_first),
            Err(PluginError::Io(_))
        ),
        "load_external_plugins_dir must propagate symlink loop Io error instead of returning Ok(0)"
    );

    assert!(
        matches!(
            registry.load_external_plugins_dir_resilient(&nested_under_file),
            Err(PluginError::Io(_))
        ),
        "load_external_plugins_dir_resilient must propagate NotADirectory Io error"
    );
    assert!(
        matches!(
            registry.prepare_external_plugins_reload(&nested_under_file),
            Err(PluginError::Io(_))
        ),
        "prepare_external_plugins_reload must propagate NotADirectory Io error"
    );
    assert!(
        matches!(
            registry.load_external_plugins_dir(&nested_under_file),
            Err(PluginError::Io(_))
        ),
        "load_external_plugins_dir must propagate NotADirectory Io error instead of returning Ok(0)"
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn pack_plugin_directory_is_deterministic_and_matches_directory_sha256_for_examples() {
    let temp = unique_temp_dir("pack-examples-determinism").expect("create temp dir");
    let examples_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("examples");

    for plugin_id in ["mock-external", "task-tracker"] {
        let source_dir = examples_root.join(plugin_id);
        let raw_manifest =
            fs::read_to_string(source_dir.join("plugin.nom")).expect("read example manifest");
        let manifest = parse_plugin_manifest(&raw_manifest).expect("parse example manifest");
        let first_output = temp.join(format!("{plugin_id}-run1.nomp"));
        let second_output = temp.join(format!("{plugin_id}-run2.nomp"));

        let first_report =
            pack_plugin_directory(&source_dir, &first_output).expect("first pack must succeed");
        let second_report =
            pack_plugin_directory(&source_dir, &second_output).expect("second pack must succeed");

        assert_eq!(first_report.plugin_id, plugin_id);
        assert_eq!(first_report.plugin_version, manifest.version);
        assert_eq!(first_report.package_sha256, second_report.package_sha256);
        assert_eq!(first_report.file_count, second_report.file_count);
        assert_eq!(
            first_report.uncompressed_bytes,
            second_report.uncompressed_bytes
        );
        assert_eq!(
            first_report.compressed_bytes,
            second_report.compressed_bytes
        );

        let first_bytes = fs::read(&first_output).expect("read first packed archive");
        let second_bytes = fs::read(&second_output).expect("read second packed archive");
        assert_eq!(
            first_bytes, second_bytes,
            "packing `{plugin_id}` twice must emit byte-identical .nomp archives"
        );
        assert_eq!(
            u64::try_from(first_bytes.len()).expect("len fits u64"),
            first_report.compressed_bytes
        );

        let expected_dir_digest =
            compute_directory_package_sha256(&source_dir).expect("compute directory digest");
        assert_eq!(
            first_report.package_sha256, expected_dir_digest,
            "pack report digest must match compute_directory_package_sha256 for `{plugin_id}`"
        );

        let reopened = NompArchive::open(&first_output).expect("NompArchive::open packed file");
        let archive_digest = reopened
            .compute_sha256_hex()
            .expect("compute archive digest");
        assert_eq!(
            archive_digest, expected_dir_digest,
            "NompArchive digest must equal directory digest for `{plugin_id}`"
        );
    }

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn pack_plugin_directory_canonical_runtime_filter_skips_repo_dev_trees() {
    let temp = unique_temp_dir("pack-canonical-runtime").expect("create temp dir");
    let repo_dir = temp.join("repo-plugin");
    fs::create_dir_all(repo_dir.join(".git")).expect("create .git");
    fs::create_dir_all(repo_dir.join(".github").join("workflows")).expect("create .github");
    fs::create_dir_all(repo_dir.join("docs")).expect("create docs");
    fs::create_dir_all(repo_dir.join("scripts")).expect("create scripts");
    fs::create_dir_all(repo_dir.join("types")).expect("create types");
    fs::create_dir_all(repo_dir.join("tests")).expect("create tests");
    fs::create_dir_all(repo_dir.join("dist")).expect("create dist");
    fs::create_dir_all(repo_dir.join("ui")).expect("create ui");

    let manifest = simple_ui_manifest("repo-demo", "0.1.0", "external");
    fs::write(repo_dir.join("plugin.nom"), &manifest).expect("write manifest");
    fs::write(
        repo_dir.join("ui").join("view.js"),
        "export const ready = true;\n",
    )
    .expect("write ui entry");
    fs::write(repo_dir.join(".git").join("HEAD"), "ref: refs/heads/main\n").expect("write git");
    fs::write(
        repo_dir.join(".github").join("workflows").join("ci.yml"),
        "name: ci\n",
    )
    .expect("write ci");
    fs::write(repo_dir.join("docs").join("guide.md"), "# Guide\n").expect("write docs");
    fs::write(repo_dir.join("scripts").join("dev.sh"), "#!/bin/sh\n").expect("write script");
    fs::write(repo_dir.join("types").join("env.d.ts"), "export {};\n").expect("write types");
    fs::write(repo_dir.join("tests").join("a.test.mjs"), "export {};\n").expect("write test");
    fs::write(repo_dir.join("dist").join("stale.nomp"), b"not-packed").expect("write dist nomp");
    fs::write(repo_dir.join("jsconfig.json"), "{}\n").expect("write jsconfig");

    let output_path = repo_dir.join("dist").join("repo-demo-0.1.0.nomp");
    let report = pack_plugin_directory_with_options(
        &repo_dir,
        &output_path,
        PackOptions {
            canonical_runtime_only: true,
        },
    )
    .expect("canonical runtime pack must succeed on repo directory");
    assert_eq!(report.plugin_id, "repo-demo");
    assert_eq!(report.file_count, 2);

    let archive = NompArchive::open(&output_path).expect("open packed archive");
    assert!(archive.has_entry("plugin.nom"));
    assert!(archive.has_entry("ui/view.js"));
    assert!(!archive.has_entry("docs/guide.md"));
    assert!(!archive.has_entry("jsconfig.json"));
    assert!(!archive.has_entry("tests/a.test.mjs"));
    assert_eq!(
        archive.compute_sha256_hex().expect("archive sha256"),
        report.package_sha256
    );

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn pack_plugin_directory_fails_closed_without_partial_outputs_on_security_violations() {
    let temp = unique_temp_dir("pack-fail-closed").expect("create temp dir");
    let out_dir = temp.join("out");
    fs::create_dir_all(&out_dir).expect("create out dir");

    // 1. Nested .nomp file inside plugin directory
    let nested_dir = temp.join("nested-nomp");
    write_unpacked_plugin(
        &nested_dir,
        "pkg",
        &simple_ui_manifest("nested-demo", "0.1.0", "external"),
        "export const ok = 1;\n",
    )
    .expect("write base plugin");
    fs::write(nested_dir.join("pkg").join("ui").join("inner.nomp"), b"zip")
        .expect("write nested nomp");
    let nested_out = out_dir.join("nested.nomp");
    assert!(
        matches!(
            pack_plugin_directory(&nested_dir.join("pkg"), &nested_out),
            Err(PluginError::InvalidArchive { .. })
        ),
        "nested .nomp archive must fail closed"
    );
    assert!(
        !nested_out.exists(),
        "failed pack must not create output file"
    );

    // 2. Hidden dot-file inside plugin directory
    let hidden_dir = temp.join("hidden-dot");
    write_unpacked_plugin(
        &hidden_dir,
        "pkg",
        &simple_ui_manifest("hidden-demo", "0.1.0", "external"),
        "export const ok = 1;\n",
    )
    .expect("write hidden base");
    fs::write(hidden_dir.join("pkg").join("ui").join(".secret"), b"nope")
        .expect("write hidden file");
    let hidden_out = out_dir.join("hidden.nomp");
    assert!(
        matches!(
            pack_plugin_directory(&hidden_dir.join("pkg"), &hidden_out),
            Err(PluginError::InvalidRelativePath)
        ),
        "hidden dot-file must fail closed"
    );
    assert!(!hidden_out.exists());

    // 3. Invalid manifest (traversal in ui.entry)
    let bad_manifest_dir = temp.join("bad-manifest");
    fs::create_dir_all(bad_manifest_dir.join("ui")).expect("create bad manifest ui");
    fs::write(
        bad_manifest_dir.join("plugin.nom"),
        r#"NOM 1.0.0

plugin 1pKgTeSt01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id bad-traversal
    name "Bad traversal"
    version 0.1.0
    origin external

    ui ui-main 2026-12-06T00:00:00Z {
        entry "../escape.js"
    }
}
"#,
    )
    .expect("write traversal manifest");
    let bad_manifest_out = out_dir.join("bad-manifest.nomp");
    assert!(
        matches!(
            pack_plugin_directory(&bad_manifest_dir, &bad_manifest_out),
            Err(PluginError::InvalidRelativePath)
        ),
        "traversal in manifest must fail closed"
    );
    assert!(!bad_manifest_out.exists());

    // 4. Oversized file (> MAX_ARCHIVE_FILE_BYTES)
    let oversized_dir = temp.join("oversized");
    write_unpacked_plugin(
        &oversized_dir,
        "pkg",
        &simple_ui_manifest("big-demo", "0.1.0", "external"),
        "export const ok = 1;\n",
    )
    .expect("write oversized base");
    let oversized_file = oversized_dir.join("pkg").join("ui").join("huge.bin");
    let file = fs::File::create(&oversized_file).expect("create oversized file");
    file.set_len(u64::try_from(MAX_ARCHIVE_FILE_BYTES + 1).expect("len fits u64"))
        .expect("set oversized length");
    drop(file);
    let oversized_out = out_dir.join("oversized.nomp");
    assert!(
        matches!(
            pack_plugin_directory(&oversized_dir.join("pkg"), &oversized_out),
            Err(PluginError::AssetTooLarge { .. } | PluginError::InvalidArchive { .. })
        ),
        "file exceeding MAX_ARCHIVE_FILE_BYTES must fail closed"
    );
    assert!(!oversized_out.exists());

    // Verify zero leftover sibling temp files in out_dir.
    let remaining_entries: Vec<PathBuf> = fs::read_dir(&out_dir)
        .expect("read out dir")
        .map(|entry| entry.expect("entry").path())
        .collect();
    assert!(
        remaining_entries.is_empty(),
        "failed packs must leave zero output or temp files: {remaining_entries:?}"
    );

    let _ = fs::remove_dir_all(&temp);
}

#[cfg(unix)]
#[test]
fn pack_plugin_directory_rejects_symlinks_and_case_collisions_without_partial_output() {
    use std::os::unix::fs::symlink;

    let temp = unique_temp_dir("pack-unix-security").expect("create temp dir");
    let out_dir = temp.join("out");
    fs::create_dir_all(&out_dir).expect("create out dir");

    // 1. Symlink inside runtime tree
    let symlink_dir = temp.join("symlink-plugin");
    write_unpacked_plugin(
        &symlink_dir,
        "pkg",
        &simple_ui_manifest("symlink-demo", "0.1.0", "external"),
        "export const ok = 1;\n",
    )
    .expect("write symlink base");
    let outside_secret = temp.join("outside.txt");
    fs::write(&outside_secret, b"secret").expect("write outside secret");
    symlink(
        &outside_secret,
        symlink_dir.join("pkg").join("ui").join("escape.js"),
    )
    .expect("create symlink");
    let symlink_out = out_dir.join("symlink.nomp");
    assert!(
        matches!(
            pack_plugin_directory(&symlink_dir.join("pkg"), &symlink_out),
            Err(PluginError::InvalidArchive { .. } | PluginError::InvalidRelativePath)
        ),
        "symlink inside plugin directory must fail closed"
    );
    assert!(!symlink_out.exists());

    // 2. Case-colliding runtime paths (ui/View.js vs ui/view.js)
    let collision_dir = temp.join("collision-plugin");
    write_unpacked_plugin(
        &collision_dir,
        "pkg",
        &simple_ui_manifest("collision-demo", "0.1.0", "external"),
        "export const lower = 1;\n",
    )
    .expect("write collision base");
    fs::write(
        collision_dir.join("pkg").join("ui").join("View.js"),
        b"export const upper = 2;\n",
    )
    .expect("write colliding upper file");
    let collision_out = out_dir.join("collision.nomp");
    assert!(
        matches!(
            pack_plugin_directory(&collision_dir.join("pkg"), &collision_out),
            Err(PluginError::InvalidArchive { .. })
        ),
        "case-colliding files must fail closed"
    );
    assert!(!collision_out.exists());

    let remaining_entries: Vec<PathBuf> = fs::read_dir(&out_dir)
        .expect("read out dir")
        .map(|entry| entry.expect("entry").path())
        .collect();
    assert_eq!(remaining_entries, Vec::<PathBuf>::new());

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn dev_directory_plugin_filters_canonical_runtime_files_and_overrides_vault_external() {
    let temp = unique_temp_dir("dev-dir-canonical").expect("create temp dir");
    let dev_root = temp.join("dev-checkout");
    fs::create_dir_all(dev_root.join("ui")).expect("create ui");
    fs::create_dir_all(dev_root.join("assets")).expect("create assets");
    fs::create_dir_all(dev_root.join("rulesets")).expect("create rulesets");
    fs::create_dir_all(dev_root.join(".git")).expect("create .git");
    fs::create_dir_all(dev_root.join("tests")).expect("create tests");
    fs::create_dir_all(dev_root.join("docs")).expect("create docs");
    fs::create_dir_all(dev_root.join("scripts")).expect("create scripts");
    fs::create_dir_all(dev_root.join("types")).expect("create types");
    fs::create_dir_all(dev_root.join("dist")).expect("create dist");
    fs::create_dir_all(dev_root.join("node_modules").join("pkg")).expect("create node_modules");
    fs::create_dir_all(dev_root.join("target").join("debug")).expect("create target");

    fs::write(
        dev_root.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 9dEvPkG001 2026-12-30T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id dev-pkg\n",
            "    name \"Dev package\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    permissions file:read\n",
            "    ui ui-main 2026-12-30T00:00:00Z {\n",
            "        entry \"ui/view.js\"\n",
            "    }\n",
            "    ruleset_file rs-main 2026-12-30T00:00:00Z {\n",
            "        path \"rulesets/schema.nom\"\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write plugin.nom");
    fs::write(
        dev_root.join("ui").join("view.js"),
        b"export const rev = 'dev-v1';\n",
    )
    .expect("write view.js");
    fs::write(
        dev_root.join("assets").join("icon.svg"),
        b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>\n",
    )
    .expect("write icon.svg");
    fs::write(
        dev_root.join("rulesets").join("schema.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "ruleset 9dEvRs0001 2026-12-30T00:00:00Z {\n",
            "    ruleset_spec 0.5.0\n",
            "    namespace dev-pkg\n",
            "    version 0.1.0\n",
            "}\n",
        ),
    )
    .expect("write ruleset");

    // Non-runtime git/dev files must be ignored during hashing and asset reads.
    fs::write(
        dev_root.join(".git").join("HEAD"),
        b"ref: refs/heads/main\n",
    )
    .expect("write .git");
    fs::write(dev_root.join("tests").join("unit.test.js"), b"test();\n").expect("write tests");
    fs::write(dev_root.join("docs").join("README.md"), b"# Docs\n").expect("write docs");
    fs::write(dev_root.join("scripts").join("build.sh"), b"#!/bin/sh\n").expect("write scripts");
    fs::write(dev_root.join("types").join("index.d.ts"), b"export {};\n").expect("write types");
    fs::write(dev_root.join("dist").join("out.nomp"), b"not-a-zip").expect("write dist");
    fs::write(
        dev_root.join("node_modules").join("pkg").join("index.js"),
        b"module.exports = 1;\n",
    )
    .expect("write node_modules");
    fs::write(
        dev_root.join("target").join("debug").join("artifact.bin"),
        b"target-bytes",
    )
    .expect("write target");

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let outside = temp.join("outside-file.txt");
        fs::write(&outside, b"outside").expect("write outside");
        symlink(&outside, dev_root.join(".git").join("ignored-link"))
            .expect("create ignored .git symlink");
        symlink(&outside, dev_root.join("node_modules").join("ignored-link"))
            .expect("create ignored node_modules symlink");
    }

    let packed_out = temp.join("dev-pkg.nomp");
    let packed_report = pack_plugin_directory_with_options(
        &dev_root,
        &packed_out,
        PackOptions {
            canonical_runtime_only: true,
        },
    )
    .expect("canonical pack must succeed");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    let staged = registry
        .prepare_dev_plugins_reload(std::slice::from_ref(&dev_root))
        .expect("dev directory must stage cleanly");
    registry
        .try_apply_staged_dev_plugins(staged)
        .expect("dev directory must apply cleanly");

    let descriptors = registry.list_plugins();
    assert_eq!(descriptors.len(), 1);
    let dev_desc = &descriptors[0];
    assert_eq!(dev_desc.id, "dev-pkg");
    assert!(dev_desc.dev_mode);
    assert!(!dev_desc.dev_trust_active);
    assert!(
        dev_desc.active,
        "dev plugin must activate even when vault allow_external is false"
    );
    assert_eq!(dev_desc.package_format, PluginPackageFormat::Directory);
    assert_eq!(
        dev_desc.package_sha256.as_deref(),
        Some(packed_report.package_sha256.as_str()),
        "dev directory digest must match canonical_runtime_only .nomp pack digest"
    );

    assert_eq!(
        registry
            .read_plugin_asset("dev-pkg", "ui/view.js", 4096)
            .expect("runtime ui asset must read"),
        b"export const rev = 'dev-v1';\n"
    );
    assert_eq!(
        registry
            .read_plugin_asset("dev-pkg", "assets/icon.svg", 4096)
            .expect("runtime assets file must read"),
        b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>\n"
    );
    for ignored_path in [
        "docs/README.md",
        "scripts/build.sh",
        "types/index.d.ts",
        "dist/out.nomp",
        "tests/unit.test.js",
    ] {
        assert!(
            matches!(
                registry.read_plugin_asset("dev-pkg", ignored_path, 4096),
                Err(PluginError::AssetNotFound | PluginError::InvalidRelativePath)
            ),
            "ignored checkout path `{ignored_path}` must not be served from dev package"
        );
    }

    // Combined staging: dev checkout must override a matching vault external plugin ID
    // even when the vault copy declares a higher SemVer, while preserving sibling vault plugins.
    let vault_ext_dir = temp.join("vault-plugins");
    write_unpacked_plugin(
        &vault_ext_dir,
        "dev-pkg-vault",
        &simple_ui_manifest("dev-pkg", "9.9.9", "external"),
        "export const rev = 'vault-9.9.9';\n",
    )
    .expect("write conflicting vault plugin");
    write_unpacked_plugin(
        &vault_ext_dir,
        "vault-sibling",
        &simple_ui_manifest("vault-sibling", "0.2.0", "external"),
        "export const rev = 'sibling';\n",
    )
    .expect("write sibling vault plugin");

    registry.set_allow_external_plugins(true);
    let combined = registry
        .prepare_external_and_dev_plugins_reload(
            Some(&vault_ext_dir),
            std::slice::from_ref(&dev_root),
        )
        .expect("combined external + dev staging must succeed");
    registry
        .try_apply_staged_external_and_dev_plugins(combined)
        .expect("combined apply must succeed");

    let combined_list = registry.list_plugins();
    assert_eq!(combined_list.len(), 2);
    let overridden = combined_list
        .iter()
        .find(|entry| entry.id == "dev-pkg")
        .expect("dev-pkg must exist");
    assert!(overridden.dev_mode);
    assert_eq!(overridden.version, "0.1.0");
    assert_eq!(
        registry
            .read_plugin_asset("dev-pkg", "ui/view.js", 4096)
            .expect("overridden dev asset"),
        b"export const rev = 'dev-v1';\n"
    );
    let sibling = combined_list
        .iter()
        .find(|entry| entry.id == "vault-sibling")
        .expect("vault-sibling must exist");
    assert!(!sibling.dev_mode);

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn dev_directory_plugin_enforces_security_origin_symlink_and_size_bounds() {
    let temp = unique_temp_dir("dev-dir-security").expect("create temp dir");
    let registry = PluginRegistry::new(PluginTrustPolicy::new());

    // 1. Rejects origin core dev plugin.
    let core_spoof = temp.join("core-spoof");
    write_unpacked_plugin(
        &temp,
        "core-spoof",
        &simple_ui_manifest("spoof-core", "0.1.0", "core"),
        "export const ok = 1;\n",
    )
    .expect("write core spoof");
    assert!(
        matches!(
            registry.prepare_dev_plugins_reload(&[core_spoof]),
            Err(PluginError::OriginMismatch)
        ),
        "dev directory declaring origin core must fail with OriginMismatch"
    );

    // 2. Rejects oversized runtime file (> MAX_ARCHIVE_FILE_BYTES).
    let oversized_dir = temp.join("oversized-dev");
    write_unpacked_plugin(
        &temp,
        "oversized-dev",
        &simple_ui_manifest("oversized-dev", "0.1.0", "external"),
        "export const ok = 1;\n",
    )
    .expect("write oversized base");
    let huge = fs::File::create(oversized_dir.join("ui").join("huge.bin")).expect("create huge");
    huge.set_len(u64::try_from(MAX_ARCHIVE_FILE_BYTES + 1).expect("fits u64"))
        .expect("set huge length");
    drop(huge);
    assert!(
        matches!(
            registry.prepare_dev_plugins_reload(&[oversized_dir]),
            Err(PluginError::AssetTooLarge { .. } | PluginError::InvalidArchive { .. })
        ),
        "dev directory with oversized runtime file must fail closed"
    );

    // 3. Rejects > MAX_ARCHIVE_ENTRIES runtime files.
    let too_many_dir = temp.join("too-many-dev");
    write_unpacked_plugin(
        &temp,
        "too-many-dev",
        &simple_ui_manifest("too-many-dev", "0.1.0", "external"),
        "export const ok = 1;\n",
    )
    .expect("write too-many base");
    let assets_dir = too_many_dir.join("assets");
    fs::create_dir_all(&assets_dir).expect("create assets");
    for index in 0..MAX_ARCHIVE_ENTRIES {
        fs::write(assets_dir.join(format!("item-{index}.txt")), b"x").expect("write item");
    }
    assert!(
        matches!(
            registry.prepare_dev_plugins_reload(&[too_many_dir]),
            Err(PluginError::InvalidArchive { .. })
        ),
        "dev directory exceeding MAX_ARCHIVE_ENTRIES runtime files must fail closed"
    );

    // 4. Unix symlink checks: symlink inside runtime tree and symlinked root directory must fail closed.
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;

        let outside_secret = temp.join("secret.txt");
        fs::write(&outside_secret, b"secret").expect("write outside secret");

        let runtime_symlink_dir = temp.join("runtime-symlink");
        write_unpacked_plugin(
            &temp,
            "runtime-symlink",
            &simple_ui_manifest("runtime-symlink", "0.1.0", "external"),
            "export const ok = 1;\n",
        )
        .expect("write runtime symlink base");
        symlink(
            &outside_secret,
            runtime_symlink_dir.join("ui").join("escape.js"),
        )
        .expect("create runtime symlink");
        assert!(
            matches!(
                registry.prepare_dev_plugins_reload(&[runtime_symlink_dir]),
                Err(PluginError::InvalidArchive { .. } | PluginError::InvalidRelativePath)
            ),
            "symlink inside canonical runtime tree must fail closed"
        );

        let clean_target = temp.join("clean-target");
        write_unpacked_plugin(
            &temp,
            "clean-target",
            &simple_ui_manifest("clean-target", "0.1.0", "external"),
            "export const ok = 1;\n",
        )
        .expect("write clean target");
        let symlinked_root = temp.join("symlinked-root");
        symlink(&clean_target, &symlinked_root).expect("create symlinked root");
        assert!(
            matches!(
                registry.prepare_dev_plugins_reload(&[symlinked_root]),
                Err(PluginError::InvalidRelativePath | PluginError::InvalidArchive { .. })
            ),
            "symlinked dev plugin root directory must fail closed"
        );
    }

    let _ = fs::remove_dir_all(&temp);
}

#[test]
fn resilient_external_reload_ignores_superseded_legacy_versions_and_reports_explicit_errors() {
    let temp = unique_temp_dir("resilient-reload-versions").expect("create temp dir");
    let ext_dir = temp.join("plugins");
    fs::create_dir_all(&ext_dir).expect("create plugins dir");

    // 1. Strictly older legacy plugin_spec 0.4.0 package superseded by valid 0.21.0 package.
    let legacy_superseded_dir = ext_dir.join("alpha-0.19.0");
    fs::create_dir_all(&legacy_superseded_dir).expect("mkdir alpha 0.19.0");
    fs::write(
        legacy_superseded_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 8aLpHa0190 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.4.0\n",
            "    id alpha-files\n",
            "    name \"Alpha Files\"\n",
            "    version 0.19.0\n",
            "    origin external\n",
            "}\n",
        ),
    )
    .expect("write legacy 0.19.0");
    write_unpacked_plugin(
        &ext_dir,
        "alpha-0.21.0",
        &simple_ui_manifest("alpha-files", "0.21.0", "external"),
        "export const rev = '0.21.0';\n",
    )
    .expect("write valid 0.21.0");

    // 2. Valid older 0.20.0 alongside 0.21.0 is also classified in ignored_older_versions.
    write_unpacked_plugin(
        &ext_dir,
        "alpha-0.20.0",
        &simple_ui_manifest("alpha-files", "0.20.0", "external"),
        "export const rev = '0.20.0';\n",
    )
    .expect("write valid 0.20.0");

    // 3. Standalone legacy plugin_spec 0.4.0 (no newer winner) must stay in skipped errors.
    let standalone_legacy = ext_dir.join("standalone-legacy");
    fs::create_dir_all(&standalone_legacy).expect("mkdir standalone legacy");
    fs::write(
        standalone_legacy.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 8sTaNd0400 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.4.0\n",
            "    id solo-old\n",
            "    name \"Solo Old\"\n",
            "    version 0.5.0\n",
            "    origin external\n",
            "}\n",
        ),
    )
    .expect("write standalone legacy");

    // 4. Broken newer version (0.22.0) alongside valid 0.21.0 must not be downgraded to ignored.
    let broken_newer = ext_dir.join("alpha-0.22.0-broken");
    fs::create_dir_all(&broken_newer).expect("mkdir broken newer");
    fs::write(
        broken_newer.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 8aLpHa0220 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.4.0\n",
            "    id alpha-files\n",
            "    name \"Alpha Broken Newer\"\n",
            "    version 0.22.0\n",
            "    origin external\n",
            "}\n",
        ),
    )
    .expect("write broken newer");

    // 5. Core-origin spoof with older version (0.1.0) alongside valid 0.21.0 must stay an error.
    let spoof_core = ext_dir.join("alpha-core-spoof");
    fs::create_dir_all(&spoof_core).expect("mkdir core spoof");
    fs::write(
        spoof_core.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 8sPoOf0100 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id alpha-files\n",
            "    name \"Core Spoof\"\n",
            "    version 0.1.0\n",
            "    origin core\n",
            "}\n",
        ),
    )
    .expect("write core spoof");

    // 6. Ambiguous winning version tie must name both candidates while valid siblings still stage.
    write_unpacked_plugin(
        &ext_dir,
        "tie-a",
        &simple_ui_manifest("tied-plugin", "0.3.0", "external"),
        "export const a = 1;\n",
    )
    .expect("write tie-a");
    write_unpacked_plugin(
        &ext_dir,
        "tie-b",
        &simple_ui_manifest("tied-plugin", "0.3.0", "external"),
        "export const b = 2;\n",
    )
    .expect("write tie-b");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    registry.set_allow_external_plugins(true);
    let (staged, report) = registry
        .prepare_external_and_dev_plugins_reload_resilient(Some(&ext_dir), &[])
        .expect("resilient reload staging must succeed despite broken siblings");
    registry
        .try_apply_staged_external_and_dev_plugins(staged)
        .expect("staged valid plugins must apply cleanly");

    assert_eq!(report.loaded_count, 1);
    let loaded = registry.list_plugins();
    assert_eq!(loaded.len(), 1);
    assert_eq!(loaded[0].id, "alpha-files");
    assert_eq!(loaded[0].version, "0.21.0");

    assert_eq!(report.ignored_older_versions.len(), 2);
    let ignored_legacy = report
        .ignored_older_versions
        .iter()
        .find(|entry| entry.candidate_name == "alpha-0.19.0")
        .expect("superseded legacy 0.19.0 must be recorded as ignored older version");
    assert_eq!(ignored_legacy.plugin_id, "alpha-files");
    assert_eq!(ignored_legacy.version, "0.19.0");
    assert_eq!(ignored_legacy.active_version, "0.21.0");
    assert_eq!(
        ignored_legacy.superseded_error_code,
        Some("unsupported_plugin_spec")
    );
    let ignored_valid = report
        .ignored_older_versions
        .iter()
        .find(|entry| entry.candidate_name == "alpha-0.20.0")
        .expect("valid older 0.20.0 must be recorded as ignored older version");
    assert_eq!(ignored_valid.superseded_error_code, None);

    assert_eq!(
        report.skipped.len(),
        4,
        "unexpected skipped list: {:?}",
        report.skipped
    );
    let standalone_err = report
        .skipped
        .iter()
        .find(|entry| entry.candidate_name == "standalone-legacy")
        .expect("standalone legacy must remain in skipped errors");
    assert_eq!(standalone_err.error_code, "unsupported_plugin_spec");
    assert_eq!(standalone_err.plugin_id.as_deref(), Some("solo-old"));
    assert_eq!(standalone_err.version.as_deref(), Some("0.5.0"));
    assert!(
        standalone_err.reason.contains("standalone-legacy")
            && standalone_err.reason.contains("found '0.4.0'")
            && standalone_err.reason.contains("line 4"),
        "expected explicit candidate and found spec in reason, got: {}",
        standalone_err.reason
    );

    let broken_newer_err = report
        .skipped
        .iter()
        .find(|entry| entry.candidate_name == "alpha-0.22.0-broken")
        .expect("broken newer 0.22.0 must remain in skipped errors");
    assert_eq!(broken_newer_err.error_code, "unsupported_plugin_spec");
    assert_eq!(broken_newer_err.version.as_deref(), Some("0.22.0"));

    let spoof_err = report
        .skipped
        .iter()
        .find(|entry| entry.candidate_name == "alpha-core-spoof")
        .expect("core-origin spoof must never be silently ignored");
    assert_eq!(spoof_err.error_code, "plugin_origin_mismatch");

    let tie_err = report
        .skipped
        .iter()
        .find(|entry| entry.plugin_id.as_deref() == Some("tied-plugin"))
        .expect("ambiguous version tie must be reported in skipped errors");
    assert_eq!(tie_err.error_code, "duplicate_plugin_id");
    assert!(
        tie_err.reason.contains("tie-a")
            && tie_err.reason.contains("tie-b")
            && tie_err.reason.contains("0.3.0"),
        "tie reason must name both candidates and version, got: {}",
        tie_err.reason
    );

    let _ = fs::remove_dir_all(&temp);
}
