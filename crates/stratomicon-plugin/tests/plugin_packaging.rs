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
    NompArchive, PluginError, PluginPackageFormat, PluginRegistry, PluginStatus, PluginTrustPolicy,
    PluginVersion, MAX_ARCHIVE_ENTRIES, MAX_VERSION_BYTES, PLUGIN_PACKAGE_EXTENSION,
};

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

struct ZipTestEntry<'a> {
    compression_method: u16,
    crc_override: Option<u32>,
    data: &'a [u8],
    external_attr: u32,
    flags: u16,
    name: &'a str,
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
}

fn build_zip_bytes(entries: &[ZipTestEntry<'_>]) -> io::Result<Vec<u8>> {
    let mut archive = Vec::new();
    let mut central_directory = Vec::new();

    for entry in entries {
        let local_header_offset = u32::try_from(archive.len()).unwrap_or(u32::MAX);
        let mut crc = Crc::new();
        crc.update(entry.data);
        let actual_crc = entry.crc_override.unwrap_or_else(|| crc.sum());
        let uncompressed_size = entry
            .uncompressed_size_override
            .unwrap_or_else(|| u32::try_from(entry.data.len()).unwrap_or(u32::MAX));

        let compressed: Vec<u8> = if entry.compression_method == 8 {
            let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
            encoder.write_all(entry.data)?;
            encoder.finish()?
        } else {
            entry.data.to_vec()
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
        archive.extend_from_slice(&compressed);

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
    plugin_spec 0.4.0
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
        .join("pdf");

    let manifest_bytes = fs::read(source_pdf.join("plugin.nom")).expect("read pdf manifest");
    let js_bytes = fs::read(source_pdf.join("ui").join("pdf-viewer.js")).expect("read pdf js");
    let css_bytes = fs::read(source_pdf.join("ui").join("pdf-viewer.css")).expect("read pdf css");
    let wasm_bytes = fs::read(source_pdf.join("pdf_inspector.wasm")).expect("read pdf wasm");

    let archive_bytes = build_zip_bytes(&[
        ZipTestEntry::stored("plugin.nom", &manifest_bytes),
        ZipTestEntry::stored("ui/", b""),
        ZipTestEntry::deflated("ui/pdf-viewer.js", &js_bytes),
        ZipTestEntry::deflated("ui/pdf-viewer.css", &css_bytes),
        ZipTestEntry::deflated("pdf_inspector.wasm", &wasm_bytes),
    ])
    .expect("build pdf zip");
    fs::write(temp.join("pdf-0.1.0.NOMP"), archive_bytes).expect("write pdf.nomp");

    let mut registry = PluginRegistry::new(PluginTrustPolicy::new());
    let loaded = registry
        .load_core_plugins_dir(&temp)
        .expect("core .nomp archive must load");
    assert_eq!(loaded, 1);

    let list = registry.list_plugins();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, "pdf");
    assert_eq!(list[0].version, "0.1.0");
    assert_eq!(list[0].package_format, PluginPackageFormat::Archive);
    assert!(list[0].wasm_artifact_available);
    assert!(list[0].wasm_enabled);

    let served_js = registry
        .read_plugin_asset("pdf", "ui/pdf-viewer.js", 4 * 1024 * 1024)
        .expect("js asset must read directly from .nomp");
    assert_eq!(served_js, js_bytes);

    let served_css = registry
        .read_plugin_asset("pdf", "ui/pdf-viewer.css", 4 * 1024 * 1024)
        .expect("css asset must read directly from .nomp");
    assert_eq!(served_css, css_bytes);

    #[cfg(feature = "wasm-runtime")]
    {
        let info = registry
            .inspect_wasm_plugin_info("pdf")
            .expect("wasm info must execute from .nomp archive");
        assert_eq!(info.plugin_id, "pdf");
        let minimal_pdf = b"%PDF-1.7\n1 0 obj << /Type /Page >> endobj\ntrailer << >>\n%%EOF\n";
        let response = registry
            .invoke_command_with_file(
                "pdf",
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
        "pdf-9.9.9.nomp",
        &simple_ui_manifest("pdf", "9.9.9", "external"),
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
    plugin_spec 0.4.0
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
    plugin_spec 0.4.0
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
    plugin_spec 0.4.0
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
    let two_mib = vec![0_u8; 2 * 1024 * 1024];
    let entry_names: Vec<String> = (0..33)
        .map(|index| format!("assets/chunk-{index}.bin"))
        .collect();
    let mut entries = Vec::with_capacity(entry_names.len() + 1);
    entries.push(ZipTestEntry::stored("plugin.nom", manifest.as_bytes()));
    for name in &entry_names {
        entries.push(ZipTestEntry::deflated(name, &two_mib));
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
