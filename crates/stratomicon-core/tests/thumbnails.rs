// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests for the central thumbnail runtime, disposable disk cache, strict error
//! handling (no silent fallback), OS thumbnailer docking, WASM `thumbnail_provider` execution,
//! vault exclusions, animated image detection, and Tier B structured file previews.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use stratomicon_core::{
    CoreApi, CoreError, LinuxOsThumbnailBackend, OsThumbnailBackend, OsThumbnailOutcome,
    OsThumbnailRequest, PreviewKind, RuntimeMode, SettingsBucket, SettingsScope, SettingsValue,
    SettingsWriteOptions, ThumbnailBucket, ThumbnailHeadResolution, ThumbnailResolution,
    LOCAL_SETTINGS_FILE_NAME,
};
use stratomicon_library::{encode_base64, sha256_bytes};
use stratomicon_plugin::{
    encode_rgba_to_png, WasmEngine, WasmFileInput, WasmModuleCacheKey, WasmModuleLoader,
    WasmPluginInfo, WasmSandboxLimits,
};

use crate::common::unique_temp_vault;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn create(label: &str) -> Result<Self, std::io::Error> {
        let path = unique_temp_vault(label);
        fs::create_dir_all(&path)?;
        Ok(Self(path))
    }

    fn path(&self) -> &std::path::Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct FakeOsThumbnailBackend {
    calls: AtomicUsize,
    mode: FakeBackendMode,
}

enum FakeBackendMode {
    FailBackend,
    InvalidBytes,
    ValidPngWithMetadata(Vec<u8>),
    Unsupported,
}

impl FakeOsThumbnailBackend {
    fn new(mode: FakeBackendMode) -> Self {
        Self {
            calls: AtomicUsize::new(0),
            mode,
        }
    }

    fn call_count(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

impl OsThumbnailBackend for FakeOsThumbnailBackend {
    fn backend_name(&self) -> &'static str {
        "os:test:fake"
    }

    fn generate_thumbnail(
        &self,
        request: &OsThumbnailRequest,
    ) -> Result<OsThumbnailOutcome, CoreError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        match &self.mode {
            FakeBackendMode::FailBackend => Err(CoreError::ThumbnailOsBackendFailed {
                detail: "simulated OS backend failure".into(),
            }),
            FakeBackendMode::InvalidBytes => {
                fs::write(&request.output_path, b"not-a-valid-png")?;
                Ok(OsThumbnailOutcome::Generated {
                    provider_id: "os:test:fake".to_owned(),
                    source_height: None,
                    source_width: None,
                })
            }
            FakeBackendMode::ValidPngWithMetadata(png_bytes) => {
                fs::write(&request.output_path, png_bytes)?;
                Ok(OsThumbnailOutcome::Generated {
                    provider_id: "os:test:fake".to_owned(),
                    source_height: Some(640),
                    source_width: Some(800),
                })
            }
            FakeBackendMode::Unsupported => Ok(OsThumbnailOutcome::Unsupported),
        }
    }
}

struct FakeWasmThumbnailEngine {
    calls: AtomicUsize,
    response_mode: FakeWasmMode,
}

enum FakeWasmMode {
    RgbaPixels,
    StrictFailure,
}

impl WasmEngine for FakeWasmThumbnailEngine {
    fn invoke_command(
        &self,
        _cache_key: &WasmModuleCacheKey,
        _load_module_bytes: WasmModuleLoader<'_>,
        command: &str,
        _payload: &serde_json::Value,
        file_input: &WasmFileInput,
        _limits: &WasmSandboxLimits,
    ) -> Result<serde_json::Value, stratomicon_plugin::PluginError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        assert_eq!(command, "render_thumb");
        assert!(
            !matches!(file_input, WasmFileInput::None),
            "WASM thumbnail_provider must receive a read-only file stream"
        );
        match self.response_mode {
            FakeWasmMode::RgbaPixels => {
                let rgba = [
                    255_u8, 128, 0, 255, 0, 128, 255, 255, 10, 20, 30, 255, 40, 50, 60, 255,
                ];
                Ok(serde_json::json!({
                    "bytesBase64": encode_base64(&rgba),
                    "format": "rgba",
                    "height": 2,
                    "sourceHeight": 400,
                    "sourceWidth": 600,
                    "status": "ok",
                    "width": 2,
                }))
            }
            FakeWasmMode::StrictFailure => {
                Err(stratomicon_plugin::PluginError::WasmExecutionFailed {
                    reason: "simulated wasm trap".into(),
                })
            }
        }
    }

    fn invoke_sync_hook(
        &self,
        _cache_key: &WasmModuleCacheKey,
        _load_module_bytes: WasmModuleLoader<'_>,
        _context: &stratomicon_plugin::SyncHookContext,
        _limits: &WasmSandboxLimits,
    ) -> Result<stratomicon_plugin::SyncDecision, stratomicon_plugin::PluginError> {
        Err(stratomicon_plugin::PluginError::WasmRuntimeUnavailable)
    }

    fn plugin_info(
        &self,
        _cache_key: &WasmModuleCacheKey,
        _load_module_bytes: WasmModuleLoader<'_>,
        _limits: &WasmSandboxLimits,
    ) -> Result<WasmPluginInfo, stratomicon_plugin::PluginError> {
        Err(stratomicon_plugin::PluginError::WasmRuntimeUnavailable)
    }
}

fn sample_valid_png_2x2() -> Result<Vec<u8>, stratomicon_plugin::PluginError> {
    let rgba = [255_u8; 16];
    encode_rgba_to_png(2, 2, &rgba)
}

fn sample_animated_gif() -> Vec<u8> {
    let mut gif = Vec::new();
    gif.extend_from_slice(b"GIF89a");
    gif.extend_from_slice(&32_u16.to_le_bytes());
    gif.extend_from_slice(&24_u16.to_le_bytes());
    gif.extend_from_slice(&[0x00, 0x00, 0x00]);
    gif.extend_from_slice(&[0x2C, 0, 0, 0, 0, 10, 0, 10, 0, 0, 2, 0]);
    gif.extend_from_slice(&[0x2C, 0, 0, 0, 0, 10, 0, 10, 0, 0, 2, 0]);
    gif.push(0x3B);
    gif
}

#[test]
fn vault_thumbnail_caches_sanitized_png_detects_animation_and_respects_exclusions(
) -> Result<(), Box<dyn std::error::Error>> {
    let vault_guard = TempDirGuard::create("thumb-cache")?;
    let vault_dir = vault_guard.path();
    let cache_guard = TempDirGuard::create("thumb-cache-store")?;
    let cache_dir = cache_guard.path();
    let assets_dir = vault_dir.join("assets");
    fs::create_dir_all(&assets_dir)?;
    fs::write(assets_dir.join("anim.gif"), sample_animated_gif())?;
    let secret_dir = vault_dir.join("private");
    fs::create_dir_all(&secret_dir)?;
    fs::write(secret_dir.join("hidden.png"), sample_valid_png_2x2()?)?;

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let settings_path = cache_dir.join(LOCAL_SETTINGS_FILE_NAME);
    core.configure_settings_path(&settings_path)?;
    core.set_thumbnail_cache_dir(cache_dir.join("thumbs"));
    let fake_backend = Arc::new(FakeOsThumbnailBackend::new(
        FakeBackendMode::ValidPngWithMetadata(sample_valid_png_2x2()?),
    ));
    core.set_os_thumbnail_backend(fake_backend.clone());
    core.open_vault(&vault_dir.to_string_lossy(), false)?;

    // First call invokes OS backend and writes sanitized PNG into disk cache.
    let first = core.resolve_vault_thumbnail("assets/anim.gif", ThumbnailBucket::Md, None)?;
    let ThumbnailResolution::Ready(first_artifact) = first else {
        return Err("expected Ready artifact".into());
    };
    assert!(!first_artifact.cache_hit);
    assert!(
        first_artifact.animated,
        "animated GIF must set animated=true"
    );
    assert_eq!((first_artifact.width, first_artifact.height), (2, 2));
    assert_eq!(fake_backend.call_count(), 1);

    // Second call hits disk cache without re-running the OS backend.
    let second = core.resolve_vault_thumbnail("assets/anim.gif", ThumbnailBucket::Md, None)?;
    let ThumbnailResolution::Ready(second_artifact) = second else {
        return Err("expected Ready cached artifact".into());
    };
    assert!(second_artifact.cache_hit);
    assert_eq!(fake_backend.call_count(), 1);
    assert_eq!(second_artifact.etag, first_artifact.etag);

    let stats = core.get_thumbnail_cache_stats();
    assert_eq!(stats.vault_entries, 1);
    assert_eq!(stats.system_entries, 0);
    assert!(stats.vault_bytes > 0);

    // Excluding `private/` must reject both existing and non-existing paths identically (zero oracle)
    // and purge the active vault's thumbnail cache.
    core.settings_set(
        &SettingsScope::global("core")?,
        "excluded_paths",
        SettingsValue::StringList(vec!["private/".to_owned()]),
        SettingsWriteOptions::new(SettingsBucket::VaultLocal),
    )?;
    assert_eq!(core.get_thumbnail_cache_stats().vault_entries, 0);

    let error_existing = core
        .resolve_vault_thumbnail("private/hidden.png", ThumbnailBucket::Sm, None)
        .expect_err("excluded existing file must fail");
    let error_missing = core
        .resolve_vault_thumbnail("private/does-not-exist.png", ThumbnailBucket::Sm, None)
        .expect_err("excluded missing file must fail");
    assert_eq!(error_existing.code(), "path_excluded");
    assert_eq!(error_missing.code(), "path_excluded");
    Ok(())
}

#[test]
fn thumbnail_runtime_surfaces_strict_errors_without_fallback(
) -> Result<(), Box<dyn std::error::Error>> {
    let vault_guard = TempDirGuard::create("thumb-strict")?;
    let vault_dir = vault_guard.path();
    let cache_guard = TempDirGuard::create("thumb-strict-store")?;
    let cache_dir = cache_guard.path();
    fs::write(vault_dir.join("photo.png"), sample_valid_png_2x2()?)?;

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.set_thumbnail_cache_dir(cache_dir.join("thumbs"));
    core.open_vault(&vault_dir.to_string_lossy(), false)?;

    // Backend failure must propagate strictly without falling back to raw bytes.
    core.set_os_thumbnail_backend(Arc::new(FakeOsThumbnailBackend::new(
        FakeBackendMode::FailBackend,
    )));
    let failed = core
        .resolve_vault_thumbnail("photo.png", ThumbnailBucket::Md, None)
        .expect_err("backend failure must return strict error");
    assert_eq!(failed.code(), "thumbnail_os_backend_failed");

    // Corrupt non-PNG output from OS backend must fail strictly with thumbnail_invalid_output.
    core.set_os_thumbnail_backend(Arc::new(FakeOsThumbnailBackend::new(
        FakeBackendMode::InvalidBytes,
    )));
    let corrupt = core
        .resolve_vault_thumbnail("photo.png", ThumbnailBucket::Md, None)
        .expect_err("corrupt PNG output must return strict error");
    assert_eq!(corrupt.code(), "thumbnail_invalid_output");

    // Unsupported type returns clean ThumbnailResolution::Unsupported (not an OS error).
    core.set_os_thumbnail_backend(Arc::new(FakeOsThumbnailBackend::new(
        FakeBackendMode::Unsupported,
    )));
    let unsupported = core.resolve_vault_thumbnail("photo.png", ThumbnailBucket::Md, None)?;
    assert!(matches!(
        unsupported,
        ThumbnailResolution::Unsupported { .. }
    ));

    // Linux backend with empty thumbnailer directory must fail strictly with unavailable.
    let empty_dirs = TempDirGuard::create("thumb-empty-xdg")?;
    let linux_empty = Arc::new(LinuxOsThumbnailBackend::with_directories_for_test(
        vec![empty_dirs.path().to_path_buf()],
        None,
        Duration::from_secs(2),
    ));
    core.set_os_thumbnail_backend(linux_empty);
    let unavailable = core
        .resolve_vault_thumbnail("photo.png", ThumbnailBucket::Md, None)
        .expect_err("empty thumbnailer registry must fail strictly");
    assert_eq!(unavailable.code(), "thumbnail_os_backend_unavailable");
    Ok(())
}

#[test]
fn wasm_thumbnail_provider_encodes_rgba_to_sanitized_png_and_propagates_traps_strictly(
) -> Result<(), Box<dyn std::error::Error>> {
    let vault_guard = TempDirGuard::create("thumb-wasm")?;
    let vault_dir = vault_guard.path();
    let cache_guard = TempDirGuard::create("thumb-wasm-store")?;
    let cache_dir = cache_guard.path();
    fs::write(vault_dir.join("archive.cbz"), b"PK\x03\x04fake-cbz-bytes")?;

    let plugins_dir = cache_dir.join("core-plugins-ok");
    let plugin_ok_dir = plugins_dir.join("core-cbz");
    fs::create_dir_all(&plugin_ok_dir)?;
    fs::write(
        plugin_ok_dir.join("plugin.nom"),
        r#"NOM 1.0.0

plugin 8cBzPrOv12 2026-12-28T00:00:00Z {
    plugin_spec 0.5.0
    id core-cbz
    name "Comic thumbs"
    version 0.1.0
    origin core
    permissions wasm:execute

    wasm wasm-1 2026-12-28T00:00:00Z {
        path "cbz.wasm"
        mode optional
        commands render_thumb
    }

    thumbnail_provider tp-1 2026-12-28T00:00:00Z {
        extensions ".cbz"
        priority 200
        wasm_command render_thumb
    }
}
"#,
    )?;
    fs::write(plugin_ok_dir.join("cbz.wasm"), b"\0asm\x01\0\0\0")?;

    let wasm_engine = Arc::new(FakeWasmThumbnailEngine {
        calls: AtomicUsize::new(0),
        response_mode: FakeWasmMode::RgbaPixels,
    });
    let mut core = CoreApi::with_clock_and_wasm_engine(
        RuntimeMode::LocalVault,
        Arc::new(stratomicon_core::SystemClock),
        wasm_engine.clone(),
    );
    core.set_thumbnail_cache_dir(cache_dir.join("thumbs"));
    core.set_os_thumbnail_backend(Arc::new(FakeOsThumbnailBackend::new(
        FakeBackendMode::FailBackend,
    )));
    core.configure_core_plugins_dir(&plugins_dir)?;
    core.open_vault(&vault_dir.to_string_lossy(), false)?;

    let resolved = core.resolve_vault_thumbnail("archive.cbz", ThumbnailBucket::Sm, None)?;
    let ThumbnailResolution::Ready(artifact) = resolved else {
        return Err("expected Ready WASM artifact".into());
    };
    assert_eq!(artifact.provider_id, "plugin:core-cbz");
    assert_eq!((artifact.width, artifact.height), (2, 2));
    assert_eq!(
        (artifact.source_width, artifact.source_height),
        (Some(600), Some(400))
    );
    assert_eq!(wasm_engine.calls.load(Ordering::SeqCst), 1);
    let _ = sha256_bytes(&artifact.bytes);

    // Failing WASM provider must error strictly rather than falling back to OS backend.
    let failing_plugins_dir = cache_dir.join("core-plugins-fail");
    let plugin_fail_dir = failing_plugins_dir.join("core-cbz-fail");
    fs::create_dir_all(&plugin_fail_dir)?;
    fs::write(
        plugin_fail_dir.join("plugin.nom"),
        r#"NOM 1.0.0

plugin 8cBzPrOv13 2026-12-28T00:00:00Z {
    plugin_spec 0.5.0
    id core-cbz-fail
    name "Comic fail"
    version 0.1.0
    origin core
    permissions wasm:execute

    wasm wasm-1 2026-12-28T00:00:00Z {
        path "cbz.wasm"
        mode optional
        commands render_thumb
    }

    thumbnail_provider tp-1 2026-12-28T00:00:00Z {
        extensions ".cbz"
        priority 200
        wasm_command render_thumb
    }
}
"#,
    )?;
    fs::write(plugin_fail_dir.join("cbz.wasm"), b"\0asm\x01\0\0\0")?;

    let failing_engine = Arc::new(FakeWasmThumbnailEngine {
        calls: AtomicUsize::new(0),
        response_mode: FakeWasmMode::StrictFailure,
    });
    let mut failing_core = CoreApi::with_clock_and_wasm_engine(
        RuntimeMode::LocalVault,
        Arc::new(stratomicon_core::SystemClock),
        failing_engine,
    );
    failing_core.set_thumbnail_cache_dir(cache_dir.join("thumbs-fail"));
    failing_core.set_os_thumbnail_backend(Arc::new(FakeOsThumbnailBackend::new(
        FakeBackendMode::ValidPngWithMetadata(sample_valid_png_2x2()?),
    )));
    failing_core.configure_core_plugins_dir(&failing_plugins_dir)?;
    failing_core.open_vault(&vault_dir.to_string_lossy(), false)?;
    let wasm_error = failing_core
        .resolve_vault_thumbnail("archive.cbz", ThumbnailBucket::Sm, None)
        .expect_err("failing WASM provider must not silently fall back");
    assert_eq!(wasm_error.code(), "thumbnail_provider_failed");
    Ok(())
}

#[test]
fn tier_b_file_previews_summarize_nom_entities_text_images_and_folders(
) -> Result<(), Box<dyn std::error::Error>> {
    let vault_guard = TempDirGuard::create("thumb-preview")?;
    let vault_dir = vault_guard.path();
    let notes_dir = vault_dir.join("notes");
    fs::create_dir_all(&notes_dir)?;
    fs::write(
        notes_dir.join("Design.nom"),
        r#"NOM 1.0.0

document 1dEsIgN123 2026-12-28T00:00:00Z {
    text blk-1 2026-12-28T00:00:00Z {
        content "Central thumbnail architecture summary."
    }
    app-media::image blk-2 2026-12-28T00:00:00Z {
        src "assets/hero.png"
    }
}
"#,
    )?;
    fs::write(
        notes_dir.join("readme.txt"),
        "Line one\nLine two\nLine three\n",
    )?;
    fs::write(notes_dir.join("anim.gif"), sample_animated_gif())?;

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.open_vault(&vault_dir.to_string_lossy(), false)?;

    let doc_preview = core.inspect_vault_file_preview("notes/Design.nom", None)?;
    assert_eq!(doc_preview.kind, PreviewKind::Document);
    assert_eq!(
        doc_preview.cover_relative_path.as_deref(),
        Some("assets/hero.png")
    );
    assert!(doc_preview
        .excerpt_lines
        .iter()
        .any(|line| line.contains("Central thumbnail architecture summary.")));

    let text_preview = core.inspect_vault_file_preview("notes/readme.txt", None)?;
    assert_eq!(text_preview.kind, PreviewKind::Text);
    assert_eq!(
        text_preview.excerpt_lines,
        vec!["Line one", "Line two", "Line three"]
    );

    let gif_preview = core.inspect_vault_file_preview("notes/anim.gif", None)?;
    assert_eq!(gif_preview.kind, PreviewKind::Image);
    assert!(gif_preview.animated);
    assert_eq!(
        (gif_preview.width, gif_preview.height),
        (Some(32), Some(24))
    );

    let folder_preview = core.inspect_vault_file_preview("notes", None)?;
    assert_eq!(folder_preview.kind, PreviewKind::Folder);
    assert_eq!(folder_preview.excerpt_lines.len(), 3);
    Ok(())
}

#[test]
fn tier_b_file_previews_classify_expanded_media_document_model_and_font_mimes(
) -> Result<(), Box<dyn std::error::Error>> {
    let vault_guard = TempDirGuard::create("thumb-preview-mimes")?;
    let vault_dir = vault_guard.path();
    let media_dir = vault_dir.join("media");
    fs::create_dir_all(&media_dir)?;

    let binary_stub = [0x00_u8, 0x01, 0x02, 0xFF, 0xFE, 0x00, 0x10, 0x20];
    let cases = [
        ("clip.mp4", PreviewKind::Video, "video/mp4", true),
        ("movie.mkv", PreviewKind::Video, "video/x-matroska", true),
        ("stream.webm", PreviewKind::Video, "video/webm", true),
        ("song.mp3", PreviewKind::Audio, "audio/mpeg", true),
        ("lossless.flac", PreviewKind::Audio, "audio/flac", true),
        ("voice.opus", PreviewKind::Audio, "audio/opus", true),
        ("iphone.heic", PreviewKind::Image, "image/heic", true),
        ("nextgen.jxl", PreviewKind::Image, "image/jxl", true),
        ("scan.tiff", PreviewKind::Image, "image/tiff", true),
        (
            "mockup.psd",
            PreviewKind::Image,
            "image/vnd.adobe.photoshop",
            true,
        ),
        ("fast.qoi", PreviewKind::Image, "image/qoi", true),
        ("book.djvu", PreviewKind::Image, "image/vnd.djvu", true),
        ("vector.eps", PreviewKind::Image, "image/x-eps", true),
        (
            "novel.epub",
            PreviewKind::Binary,
            "application/epub+zip",
            false,
        ),
        (
            "report.docx",
            PreviewKind::Binary,
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            false,
        ),
        ("scene.glb", PreviewKind::Binary, "model/gltf-binary", false),
        ("part.stl", PreviewKind::Binary, "model/stl", false),
        ("web.woff2", PreviewKind::Binary, "font/woff2", false),
    ];

    for (file_name, _, _, _) in cases {
        fs::write(media_dir.join(file_name), binary_stub)?;
    }

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.open_vault(&vault_dir.to_string_lossy(), false)?;

    for (file_name, expected_kind, expected_mime, expected_thumb_supported) in cases {
        let relative = format!("media/{file_name}");
        let preview = core.inspect_vault_file_preview(&relative, None)?;
        assert_eq!(
            preview.kind, expected_kind,
            "unexpected PreviewKind for `{relative}`"
        );
        assert_eq!(
            preview.mime_type, expected_mime,
            "unexpected mime_type for `{relative}`"
        );
        assert_eq!(
            preview.thumbnail_supported, expected_thumb_supported,
            "unexpected thumbnail_supported for `{relative}`"
        );
    }
    Ok(())
}

#[test]
fn tier_b_previews_skip_hidden_entries_symlinks_and_filter_exclusions_including_nom_covers(
) -> Result<(), Box<dyn std::error::Error>> {
    let vault_guard = TempDirGuard::create("thumb-preview-exclusions")?;
    let vault_dir = vault_guard.path();
    let outside_guard = TempDirGuard::create("thumb-preview-outside")?;
    let outside_dir = outside_guard.path();
    fs::write(outside_dir.join("external.txt"), "outside")?;

    fs::create_dir_all(vault_dir.join("private"))?;
    fs::create_dir_all(vault_dir.join("notes"))?;
    fs::create_dir_all(vault_dir.join("notes/.hidden-dir"))?;
    fs::write(
        vault_dir.join("private/secret.png"),
        sample_valid_png_2x2()?,
    )?;
    fs::write(vault_dir.join("notes/.dotfile"), "hidden")?;
    fs::write(vault_dir.join("notes/visible.txt"), "hello")?;
    fs::write(vault_dir.join("notes/secret.txt"), "excluded by glob")?;
    fs::write(
        vault_dir.join("notes/OnlyExcludedCover.nom"),
        r#"NOM 1.0.0

document 1cOvExCl01 2026-12-28T00:00:00Z {
    app-media::image blk-1 2026-12-28T00:00:00Z {
        src "private/secret.png"
    }
}
"#,
    )?;
    fs::write(
        vault_dir.join("notes/FallbackCover.nom"),
        r#"NOM 1.0.0

document 1cOvFbCk02 2026-12-28T00:00:00Z {
    app-media::image blk-1 2026-12-28T00:00:00Z {
        src "private/secret.png"
    }
    app-media::image blk-2 2026-12-28T00:00:00Z {
        src "assets/public.png"
    }
}
"#,
    )?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(
            outside_dir.join("external.txt"),
            vault_dir.join("notes/linked.txt"),
        )?;
        symlink(outside_dir, vault_dir.join("notes/linked-dir"))?;
    }

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let config_guard = TempDirGuard::create("thumb-preview-excl-cfg")?;
    core.configure_settings_path(&config_guard.path().join(LOCAL_SETTINGS_FILE_NAME))?;
    core.open_vault(&vault_dir.to_string_lossy(), false)?;
    core.settings_set(
        &SettingsScope::global("core")?,
        "excluded_paths",
        SettingsValue::StringList(vec!["private/".to_owned(), "notes/secret.txt".to_owned()]),
        SettingsWriteOptions::new(SettingsBucket::VaultLocal),
    )?;

    // Vault root folder preview must skip `.stratomicon` and excluded `private/`.
    let root_preview = core.inspect_vault_file_preview("", None)?;
    assert_eq!(root_preview.kind, PreviewKind::Folder);
    assert!(
        !root_preview
            .excerpt_lines
            .iter()
            .any(|name| name.starts_with('.') || name.starts_with("private")),
        "root folder preview must skip hidden and excluded entries: {:?}",
        root_preview.excerpt_lines
    );

    // Subfolder preview must skip dot-prefixed entries, symlinks, and excluded files.
    let notes_preview = core.inspect_vault_file_preview("notes", None)?;
    assert_eq!(notes_preview.kind, PreviewKind::Folder);
    assert_eq!(
        notes_preview.excerpt_lines,
        vec![
            "FallbackCover.nom".to_owned(),
            "OnlyExcludedCover.nom".to_owned(),
            "visible.txt".to_owned(),
        ]
    );

    // `.nom` cover discovery must filter out excluded `private/secret.png`.
    let only_excluded = core.inspect_vault_file_preview("notes/OnlyExcludedCover.nom", None)?;
    assert_eq!(only_excluded.cover_relative_path, None);

    let fallback = core.inspect_vault_file_preview("notes/FallbackCover.nom", None)?;
    assert_eq!(
        fallback.cover_relative_path.as_deref(),
        Some("assets/public.png")
    );
    Ok(())
}

#[cfg(unix)]
#[test]
fn prepared_vault_thumbnail_rejects_ancestor_swapped_to_external_symlink_before_execution(
) -> Result<(), Box<dyn std::error::Error>> {
    use std::os::unix::fs::symlink;

    let vault_guard = TempDirGuard::create("thumb-toctou-vault")?;
    let vault_dir = vault_guard.path();
    let outside_guard = TempDirGuard::create("thumb-toctou-outside")?;
    let outside_dir = outside_guard.path();
    let cache_guard = TempDirGuard::create("thumb-toctou-cache")?;

    fs::create_dir_all(vault_dir.join("assets"))?;
    fs::write(vault_dir.join("assets/pic.png"), sample_valid_png_2x2()?)?;
    fs::write(outside_dir.join("pic.png"), sample_valid_png_2x2()?)?;

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.set_thumbnail_cache_dir(cache_guard.path().join("thumbs"));
    let fake_backend = Arc::new(FakeOsThumbnailBackend::new(
        FakeBackendMode::ValidPngWithMetadata(sample_valid_png_2x2()?),
    ));
    core.set_os_thumbnail_backend(fake_backend.clone());
    core.open_vault(&vault_dir.to_string_lossy(), false)?;

    let job = core.prepare_vault_thumbnail("assets/pic.png", ThumbnailBucket::Sm, None)?;

    // Swap `assets` directory with a symlink pointing outside the vault before off-lock execution.
    fs::remove_dir_all(vault_dir.join("assets"))?;
    symlink(outside_dir, vault_dir.join("assets"))?;

    let outcome = core.thumbnail_runtime().execute_job(&job);
    assert!(
        matches!(outcome, Err(CoreError::InvalidRelativeVaultPath)),
        "swapped ancestor symlink must fail closed with InvalidRelativeVaultPath, got {outcome:?}"
    );
    assert_eq!(
        fake_backend.call_count(),
        0,
        "OS thumbnail backend must never be invoked when ancestor containment fails"
    );
    Ok(())
}

#[test]
fn execute_head_job_serves_metadata_on_cache_miss_hit_and_unsupported(
) -> Result<(), Box<dyn std::error::Error>> {
    let vault_guard = TempDirGuard::create("thumb-head-vault")?;
    let vault_dir = vault_guard.path();
    let cache_guard = TempDirGuard::create("thumb-head-cache")?;
    let cache_dir = cache_guard.path();
    let assets_dir = vault_dir.join("assets");
    fs::create_dir_all(&assets_dir)?;
    fs::write(assets_dir.join("anim.gif"), sample_animated_gif())?;
    fs::write(assets_dir.join("notes.txt"), b"plain text")?;

    let expected_png = sample_valid_png_2x2()?;
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.set_thumbnail_cache_dir(cache_dir.join("thumbs"));
    let fake_backend = Arc::new(FakeOsThumbnailBackend::new(
        FakeBackendMode::ValidPngWithMetadata(expected_png.clone()),
    ));
    core.set_os_thumbnail_backend(fake_backend.clone());
    core.open_vault(&vault_dir.to_string_lossy(), false)?;

    let job = core.prepare_vault_thumbnail("assets/anim.gif", ThumbnailBucket::Md, None)?;
    let runtime = core.thumbnail_runtime();

    // First HEAD populates disk cache and projects exact metadata.
    let first = runtime.execute_head_job(&job)?;
    let ThumbnailHeadResolution::Ready(first_meta) = first else {
        return Err("expected Ready HEAD metadata on cold cache".into());
    };
    assert!(!first_meta.cache_hit);
    assert!(first_meta.animated);
    assert_eq!((first_meta.width, first_meta.height), (2, 2));
    assert!(first_meta.content_length > 0);
    assert_eq!(fake_backend.call_count(), 1);

    // Second HEAD hits header-only disk cache fast path without invoking OS backend.
    let second = runtime.execute_head_job(&job)?;
    let ThumbnailHeadResolution::Ready(second_meta) = second else {
        return Err("expected Ready HEAD metadata on warm cache".into());
    };
    assert!(second_meta.cache_hit);
    assert_eq!(second_meta.etag, first_meta.etag);
    assert_eq!(second_meta.content_length, first_meta.content_length);
    assert_eq!((second_meta.width, second_meta.height), (2, 2));
    assert_eq!(fake_backend.call_count(), 1);

    // Full GET returns identical byte length and ETag from the same cache entry.
    let full = runtime.execute_job(&job)?;
    let ThumbnailResolution::Ready(artifact) = full else {
        return Err("expected Ready artifact after HEAD cache warm".into());
    };
    assert!(artifact.cache_hit);
    assert_eq!(
        u64::try_from(artifact.bytes.len()).unwrap_or(0),
        second_meta.content_length
    );
    assert_eq!(artifact.etag, second_meta.etag);
    assert_eq!(fake_backend.call_count(), 1);

    // Unsupported type returns ThumbnailHeadResolution::Unsupported cleanly.
    core.set_os_thumbnail_backend(Arc::new(FakeOsThumbnailBackend::new(
        FakeBackendMode::Unsupported,
    )));
    let unsupported_job =
        core.prepare_vault_thumbnail("assets/notes.txt", ThumbnailBucket::Md, None)?;
    let unsupported = runtime.execute_head_job(&unsupported_job)?;
    assert!(matches!(
        unsupported,
        ThumbnailHeadResolution::Unsupported {
            animated: false,
            ..
        }
    ));
    Ok(())
}

#[test]
fn inspect_vault_file_preview_derives_nom_size_safely_and_rejects_symlinks(
) -> Result<(), Box<dyn std::error::Error>> {
    let vault = TempDirGuard::create("nom-preview-safe-size")?;
    let vault_dir = vault.path();
    let notes_dir = vault_dir.join("notes");
    fs::create_dir_all(&notes_dir)?;
    let nom_source = concat!(
        "NOM 1.0.0\n\n",
        "record 4pRvSz0001 2026-12-30T00:00:00Z {\n",
        "    note n1 2026-12-30T00:00:00Z {\n",
        "        body \"UTF-8 preview payload Übersicht 𐍈\"\n",
        "    }\n",
        "}\n",
    );
    fs::write(notes_dir.join("Alpha.nom"), nom_source.as_bytes())?;

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.open_vault(&vault_dir.to_string_lossy(), false)?;

    let preview = core.inspect_vault_file_preview("notes/Alpha.nom", None)?;
    assert_eq!(preview.kind, PreviewKind::Document);
    assert_eq!(
        preview.size_bytes,
        u64::try_from(nom_source.len()).unwrap_or(0),
        "nom preview size_bytes must match exact UTF-8 byte length of loaded raw_nom"
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;

        let outside = TempDirGuard::create("nom-preview-outside")?;
        let outside_nom = outside.path().join("secret.nom");
        fs::write(&outside_nom, nom_source.as_bytes())?;
        symlink(&outside_nom, notes_dir.join("Linked.nom"))?;

        let result = core.inspect_vault_file_preview("notes/Linked.nom", None);
        assert!(
            matches!(result, Err(CoreError::InvalidRelativeVaultPath)),
            "symlinked .nom preview must fail closed with InvalidRelativeVaultPath, got {result:?}"
        );
    }

    Ok(())
}
