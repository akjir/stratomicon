// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end integration tests for `strat-plugin` (`init`, `check`, `pack`, `inspect`, `dev`).

#![forbid(unsafe_code)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::Value;
use stratomicon_library::sha256_hex;
use stratomicon_plugin::{compute_directory_package_sha256, NompArchive};
use stratomicon_plugin_cli::run_cli;

static CLI_TEST_COUNTER: AtomicU64 = AtomicU64::new(1);

fn unique_temp_dir(label: &str) -> Result<PathBuf, std::io::Error> {
    let sequence = CLI_TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!(
        "stratomicon-plugin-cli-{}-{sequence}-{label}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&path);
    fs::create_dir_all(&path)?;
    Ok(path)
}

fn examples_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("examples")
}

fn parse_json_stdout(stdout: &str) -> Result<Value, serde_json::Error> {
    serde_json::from_str(stdout)
}

fn error_codes_from_check_json(value: &Value) -> Vec<String> {
    value["errors"].as_array().map_or_default(|items| {
        items
            .iter()
            .filter_map(|item| item["code"].as_str().map(str::to_owned))
            .collect()
    })
}

fn write_minimal_plugin(dir: &Path, manifest: &str) -> Result<(), std::io::Error> {
    fs::create_dir_all(dir.join("ui"))?;
    fs::write(dir.join("plugin.nom"), manifest)
}

#[test]
fn init_all_four_templates_immediately_pass_check_and_pack() {
    let root = unique_temp_dir("init-all-templates").expect("create temp dir");

    for (template, plugin_id) in [
        ("window-multi", "demo-multi"),
        ("window-single", "demo-single"),
        ("block-handler", "demo-block"),
        ("declarative", "demo-decl"),
    ] {
        let plugin_dir = root.join(plugin_id);
        let dir_arg = plugin_dir.to_str().expect("utf8 path");

        let init_out = run_cli([
            "strat-plugin",
            "init",
            plugin_id,
            "--template",
            template,
            "--dir",
            dir_arg,
            "--json",
        ]);
        assert_eq!(
            init_out.exit_code, 0,
            "init `{template}` failed: {}",
            init_out.stderr
        );
        let init_json = parse_json_stdout(&init_out.stdout).expect("valid init json");
        assert_eq!(init_json["pluginId"], plugin_id);
        assert_eq!(init_json["template"], template);

        // Re-running init without --force must refuse non-empty directory.
        let refuse_out = run_cli([
            "strat-plugin",
            "init",
            plugin_id,
            "--template",
            template,
            "--dir",
            dir_arg,
        ]);
        assert_ne!(
            refuse_out.exit_code, 0,
            "init without --force must reject non-empty directory"
        );

        let check_out = run_cli(["strat-plugin", "check", dir_arg, "--json"]);
        assert_eq!(
            check_out.exit_code, 0,
            "check `{template}` failed: stdout={} stderr={}",
            check_out.stdout, check_out.stderr
        );
        let check_json = parse_json_stdout(&check_out.stdout).expect("valid check json");
        assert!(check_json["ok"].as_bool().unwrap_or(false));
        assert_eq!(
            check_json["errors"]
                .as_array()
                .expect("errors array")
                .as_slice(),
            [] as [Value; 0]
        );
        assert_eq!(
            check_json["warnings"]
                .as_array()
                .expect("warnings array")
                .as_slice(),
            [] as [Value; 0]
        );

        let pack_out = run_cli(["strat-plugin", "pack", dir_arg, "--json"]);
        assert_eq!(
            pack_out.exit_code, 0,
            "pack `{template}` failed: stdout={} stderr={}",
            pack_out.stdout, pack_out.stderr
        );
        let pack_json = parse_json_stdout(&pack_out.stdout).expect("valid pack json");
        let archive_path = PathBuf::from(pack_json["outputPath"].as_str().expect("outputPath"));
        assert!(archive_path.is_file(), "packed .nomp archive must exist");
        let reopened = NompArchive::open(&archive_path).expect("open packed archive");
        assert_eq!(
            reopened.compute_sha256_hex().expect("archive sha256"),
            pack_json["packageSha256"].as_str().expect("packageSha256")
        );
    }

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn init_templates_emit_modernized_ui_kit_and_auto_form_contracts() {
    let root = unique_temp_dir("init-modernized-contracts").expect("create temp dir");

    // 1. window-multi: disposable scope, tile visibility, config.watch, createConfigForm, SDK & CI hints
    let multi_dir = root.join("demo-multi");
    let multi_init = run_cli([
        "strat-plugin",
        "init",
        "demo-multi",
        "--template",
        "window-multi",
        "--dir",
        multi_dir.to_str().expect("utf8"),
    ]);
    assert_eq!(
        multi_init.exit_code, 0,
        "init window-multi failed: {}",
        multi_init.stderr
    );
    let multi_window_js =
        fs::read_to_string(multi_dir.join("ui").join("window.js")).expect("read window.js");
    assert!(multi_window_js.contains("createDisposableScope"));
    assert!(multi_window_js.contains("observeTileVisibility"));
    assert!(multi_window_js.contains("context.config?.watch?.("));

    let multi_settings_js =
        fs::read_to_string(multi_dir.join("ui").join("settings.js")).expect("read settings.js");
    assert!(multi_settings_js.contains("createConfigForm"));
    assert!(multi_settings_js.contains("getActiveSchema"));
    assert!(multi_settings_js.contains("demo-multi::config"));
    assert!(multi_settings_js.contains("showResetButton: true"));

    let multi_test_js = fs::read_to_string(multi_dir.join("tests").join("plugin.test.mjs"))
        .expect("read window-multi test");
    assert!(multi_test_js.contains("createPluginTestHost"));

    let multi_ci_yml = fs::read_to_string(
        multi_dir
            .join(".github")
            .join("workflows")
            .join("plugin-ci.yml"),
    )
    .expect("read plugin-ci.yml");
    assert!(multi_ci_yml.contains("plugin-verify.yml"));
    assert!(multi_ci_yml.contains("node --test --test-force-exit --test-timeout=30000 tests"));
    assert!(multi_ci_yml.contains("strat-plugin check ."));
    assert!(multi_ci_yml.contains("strat-plugin pack ."));

    // 2. window-single: auto_form manifest metadata + reactive density & lifecycle helpers
    let single_dir = root.join("demo-single");
    let single_init = run_cli([
        "strat-plugin",
        "init",
        "demo-single",
        "--template",
        "window-single",
        "--dir",
        single_dir.to_str().expect("utf8"),
    ]);
    assert_eq!(
        single_init.exit_code, 0,
        "init window-single failed: {}",
        single_init.stderr
    );
    let single_manifest =
        fs::read_to_string(single_dir.join("plugin.nom")).expect("read window-single plugin.nom");
    assert!(single_manifest.contains("auto_form true"));
    assert!(single_manifest.contains("settings_title \"Demo single\""));
    assert!(single_manifest.contains("settings_order 50"));

    let single_inspect = run_cli([
        "strat-plugin",
        "inspect",
        single_dir.to_str().expect("utf8"),
        "--json",
    ]);
    assert_eq!(
        single_inspect.exit_code, 0,
        "inspect window-single failed: {}",
        single_inspect.stderr
    );
    let single_json = parse_json_stdout(&single_inspect.stdout).expect("valid single inspect json");
    let single_section = &single_json["manifest"]["configSections"][0];
    assert!(single_section["autoForm"].as_bool().unwrap_or(false));
    assert_eq!(single_section["settingsTitle"], "Demo single");
    assert_eq!(single_section["settingsOrder"], 50);

    let single_plugin_js =
        fs::read_to_string(single_dir.join("ui").join("plugin.js")).expect("read plugin.js");
    assert!(single_plugin_js.contains("createDisposableScope"));
    assert!(single_plugin_js.contains("observeTileVisibility"));
    assert!(single_plugin_js.contains("context.config?.watch?.("));

    // 3. block-handler: defineNomElement delegation + patchNomBlockFields + dual unit tests
    let block_dir = root.join("demo-block");
    let block_init = run_cli([
        "strat-plugin",
        "init",
        "demo-block",
        "--template",
        "block-handler",
        "--dir",
        block_dir.to_str().expect("utf8"),
    ]);
    assert_eq!(
        block_init.exit_code, 0,
        "init block-handler failed: {}",
        block_init.stderr
    );
    let block_js =
        fs::read_to_string(block_dir.join("ui").join("block.js")).expect("read block.js");
    assert!(block_js.contains("registerNomComponents(globalObject = globalThis, ui = null)"));
    assert!(block_js.contains("defineNomElement"));
    assert!(block_js.contains("patchNomBlockFields"));

    let block_test_js = fs::read_to_string(block_dir.join("tests").join("plugin.test.mjs"))
        .expect("read block-handler test");
    assert!(block_test_js.contains("registerNomComponents(fakeGlobal)"));
    assert!(block_test_js.contains("registerNomComponents(fakeGlobal, mockUi)"));
    assert!(block_test_js.contains("defineNomElement"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn check_catches_invalid_rulesets_core_namespace_css_js_sinks_missing_slot_entry_and_cycles() {
    let root = unique_temp_dir("check-defects").expect("create temp dir");

    // 1. Forbidden `core` namespace in external ruleset
    let core_ns_dir = root.join("core-ns");
    fs::create_dir_all(core_ns_dir.join("rulesets")).expect("create rulesets");
    fs::write(
        core_ns_dir.join("plugin.nom"),
        r#"NOM 1.0.0

plugin 1cHkTeSt01 2026-12-30T00:00:00Z {
    plugin_spec 0.5.0
    id bad-ns
    name "Bad namespace"
    version 0.1.0
    origin external

    ruleset_file rs0001 2026-12-30T00:00:00Z {
        path "rulesets/bad.nom"
    }
}
"#,
    )
    .expect("write manifest");
    fs::write(
        core_ns_dir.join("rulesets").join("bad.nom"),
        r"NOM 1.0.0

ruleset 2cHkTeSt02 2026-12-30T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace core

    entity_rule er0001 2026-12-30T00:00:00Z {
        directive document
        blocks open
    }
}
",
    )
    .expect("write bad namespace ruleset");
    let ns_out = run_cli([
        "strat-plugin",
        "check",
        core_ns_dir.to_str().expect("utf8"),
        "--json",
    ]);
    assert_eq!(ns_out.exit_code, 1);
    let ns_json = parse_json_stdout(&ns_out.stdout).expect("valid ns json");
    assert!(!ns_json["ok"].as_bool().unwrap_or(true));
    assert!(error_codes_from_check_json(&ns_json)
        .iter()
        .any(|code| code == "NamespaceMismatch"));

    // 2. Invalid ruleset syntax / unknown meta directive
    let bad_rs_dir = root.join("bad-rs");
    fs::create_dir_all(bad_rs_dir.join("rulesets")).expect("create bad-rs rulesets");
    fs::write(
        bad_rs_dir.join("plugin.nom"),
        r#"NOM 1.0.0

plugin 1cHkTeSt03 2026-12-30T00:00:00Z {
    plugin_spec 0.5.0
    id bad-rs
    name "Bad ruleset"
    version 0.1.0
    origin external

    ruleset_file rs0001 2026-12-30T00:00:00Z {
        path "rulesets/broken.nom"
    }
}
"#,
    )
    .expect("write bad-rs manifest");
    fs::write(
        bad_rs_dir.join("rulesets").join("broken.nom"),
        r"NOM 1.0.0

ruleset 2cHkTeSt04 2026-12-30T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace bad-rs
    bogus_directive nope
}
",
    )
    .expect("write broken ruleset");
    let rs_out = run_cli([
        "strat-plugin",
        "check",
        bad_rs_dir.to_str().expect("utf8"),
        "--json",
    ]);
    assert_eq!(rs_out.exit_code, 1);
    let rs_json = parse_json_stdout(&rs_out.stdout).expect("valid rs json");
    assert!(error_codes_from_check_json(&rs_json)
        .iter()
        .any(|code| code == "UnknownMetaDirective"));

    // 3. Hardcoded hex colors, !important, z-index > 1200, .innerHTML, missing ui_slot.entry, cyclic JS imports
    let lint_dir = root.join("lint-defects");
    write_minimal_plugin(
        &lint_dir,
        r#"NOM 1.0.0

plugin 1cHkTeSt05 2026-12-30T00:00:00Z {
    plugin_spec 0.5.0
    id lint-bad
    name "Lint bad"
    version 0.1.0
    origin external

    ui_slot sl0001 2026-12-30T00:00:00Z {
        id main
        region window
        title "Main"
        window_mode multi
        entry "ui/a.js"
        styles "ui/bad.css"
    }

    ui_slot sl0002 2026-12-30T00:00:00Z {
        id missing-slot
        region settings
        title "Missing"
        entry "ui/does-not-exist.js"
    }
}
"#,
    )
    .expect("write minimal plugin");
    fs::write(
        lint_dir.join("ui").join("bad.css"),
        ".bad { color: #ff0000; display: block !important; z-index: 9999; }\n",
    )
    .expect("write bad css");
    fs::write(
        lint_dir.join("ui").join("a.js"),
        "import { bVal } from \"./b.js\";\nexport function run(el) { el.innerHTML = bVal; }\n",
    )
    .expect("write a.js");
    fs::write(
        lint_dir.join("ui").join("b.js"),
        "import { run } from \"./a.js\";\nexport const bVal = typeof run;\n",
    )
    .expect("write b.js");

    let lint_out = run_cli([
        "strat-plugin",
        "check",
        lint_dir.to_str().expect("utf8"),
        "--json",
    ]);
    assert_eq!(lint_out.exit_code, 1);
    let lint_json = parse_json_stdout(&lint_out.stdout).expect("valid lint json");
    let codes = error_codes_from_check_json(&lint_json);
    for expected_code in [
        "missing_ui_slot_entry",
        "css_hardcoded_hex_color",
        "css_forbidden_important",
        "css_z_index_exceeded",
        "js_forbidden_dom_sink",
        "js_circular_import",
    ] {
        assert!(
            codes.iter().any(|code| code == expected_code),
            "expected error code `{expected_code}` in {codes:?}"
        );
    }

    // 4. Pack must abort when check fails and must not emit a .nomp file
    let pack_out_file = root.join("should-not-exist.nomp");
    let pack_out = run_cli([
        "strat-plugin",
        "pack",
        lint_dir.to_str().expect("utf8"),
        "--out",
        pack_out_file.to_str().expect("utf8"),
        "--json",
    ]);
    assert_eq!(pack_out.exit_code, 1);
    assert!(!pack_out_file.exists());

    // 5. Vendor notice digest verification (pass + mismatch failure)
    let vendor_dir = root.join("vendor-check");
    fs::create_dir_all(vendor_dir.join("vendor")).expect("create vendor");
    fs::write(
        vendor_dir.join("plugin.nom"),
        r#"NOM 1.0.0

plugin 1cHkTeSt06 2026-12-30T00:00:00Z {
    plugin_spec 0.5.0
    id vendor-demo
    name "Vendor demo"
    version 0.1.0
    origin external
}
"#,
    )
    .expect("write vendor manifest");
    fs::write(vendor_dir.join("vendor").join("LICENSE"), "MIT License\n").expect("write license");
    let lib_bytes = b"export const v = 1;\n";
    fs::write(vendor_dir.join("vendor").join("lib.js"), lib_bytes).expect("write lib");
    let good_sha = sha256_hex(lib_bytes);
    let notices = serde_json::json!({
        "packages": [{
            "name": "example-lib",
            "version": "1.0.0",
            "spdxLicense": "MIT",
            "licenseFile": "LICENSE",
            "sourceUrl": "https://example.com/lib",
            "files": {
                "lib.js": good_sha
            }
        }]
    });
    fs::write(
        vendor_dir.join("vendor").join("THIRD_PARTY_NOTICES.json"),
        serde_json::to_string_pretty(&notices).expect("serialize notices"),
    )
    .expect("write notices");
    let vendor_ok = run_cli([
        "strat-plugin",
        "check",
        vendor_dir.to_str().expect("utf8"),
        "--json",
    ]);
    assert_eq!(vendor_ok.exit_code, 0, "valid vendor notices must pass");

    fs::write(vendor_dir.join("vendor").join("lib.js"), b"tampered\n").expect("tamper lib");
    let vendor_bad = run_cli([
        "strat-plugin",
        "check",
        vendor_dir.to_str().expect("utf8"),
        "--json",
    ]);
    assert_eq!(vendor_bad.exit_code, 1);
    let vendor_bad_json = parse_json_stdout(&vendor_bad.stdout).expect("valid vendor bad json");
    assert!(error_codes_from_check_json(&vendor_bad_json)
        .iter()
        .any(|code| code == "vendor_sha256_mismatch"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn inspect_json_emits_manifest_trust_profile_rulesets_and_views_for_examples() {
    let examples = examples_dir();

    // 1. mock-external (UI + config block_rule)
    let mock_dir = examples.join("mock-external");
    let mock_out = run_cli([
        "strat-plugin",
        "inspect",
        mock_dir.to_str().expect("utf8"),
        "--json",
    ]);
    assert_eq!(
        mock_out.exit_code, 0,
        "inspect mock-external failed: {}",
        mock_out.stderr
    );
    let mock_json = parse_json_stdout(&mock_out.stdout).expect("valid mock json");
    assert_eq!(mock_json["manifest"]["id"], "mock-external");
    assert_eq!(
        mock_json["trustProfile"]["executionModel"],
        "isolated_iframe_context"
    );
    assert_eq!(
        mock_json["trustProfile"]["isolationLevel"],
        "iframe_sandbox"
    );
    assert_eq!(
        mock_json["packageSha256"].as_str().expect("sha256"),
        compute_directory_package_sha256(&mock_dir).expect("dir sha256")
    );
    let mock_rulesets = mock_json["rulesets"].as_array().expect("rulesets array");
    assert_eq!(mock_rulesets.len(), 1);
    let block_rules = mock_rulesets[0]["blockRules"]
        .as_array()
        .expect("blockRules");
    assert_eq!(block_rules.len(), 1);
    assert_eq!(block_rules[0]["directive"], "mock-external::config");
    let ping_field = &block_rules[0]["fields"][0];
    assert_eq!(ping_field["name"], "ping_count");
    assert_eq!(ping_field["args"][0]["primitiveType"], "int");
    assert_eq!(ping_field["args"][0]["defaultValue"], 0);
    assert_eq!(ping_field["args"][0]["intRange"]["min"], 0);
    assert_eq!(ping_field["args"][0]["intRange"]["max"], 1_000_000);

    // 2. task-tracker (DeclarativeOnly entity_rule + 3 views)
    let task_dir = examples.join("task-tracker");
    let task_out = run_cli([
        "strat-plugin",
        "inspect",
        task_dir.to_str().expect("utf8"),
        "--json",
    ]);
    assert_eq!(
        task_out.exit_code, 0,
        "inspect task-tracker failed: {}",
        task_out.stderr
    );
    let task_json = parse_json_stdout(&task_out.stdout).expect("valid task json");
    assert_eq!(task_json["manifest"]["id"], "task-tracker");
    assert_eq!(
        task_json["trustProfile"]["executionModel"],
        "declarative_only"
    );
    assert_eq!(task_json["trustProfile"]["riskLevel"], "low");
    assert_eq!(
        task_json["declarativeViews"]
            .as_array()
            .expect("declarativeViews")
            .len(),
        3
    );
    let entity_rules = task_json["rulesets"][0]["entityRules"]
        .as_array()
        .expect("entityRules");
    assert_eq!(entity_rules.len(), 1);
    assert_eq!(entity_rules[0]["directive"], "task-tracker::task");
    let status_field = &entity_rules[0]["fields"][0];
    assert_eq!(status_field["name"], "status");
    assert_eq!(status_field["args"][0]["primitiveType"], "enum");
    assert_eq!(status_field["args"][0]["defaultValue"], "todo");
    assert_eq!(
        status_field["args"][0]["enumValues"],
        serde_json::json!(["todo", "in_progress", "review", "done"])
    );
}

#[test]
fn dev_once_mirrors_only_canonical_runtime_files_and_matches_canonical_sha256() {
    let root = unique_temp_dir("dev-once-mirror").expect("create temp dir");
    let source_dir = root.join("dev-plugin");
    let vault_dir = root.join("vault");
    fs::create_dir_all(&vault_dir).expect("create vault");

    // Scaffold window-multi plugin (which creates jsconfig.json, tests/, .github/)
    let init_out = run_cli([
        "strat-plugin",
        "init",
        "live-demo",
        "--template",
        "window-multi",
        "--dir",
        source_dir.to_str().expect("utf8"),
    ]);
    assert_eq!(init_out.exit_code, 0, "init failed: {}", init_out.stderr);

    // Add extra repository-only dev trees that must never be copied into the vault.
    fs::create_dir_all(source_dir.join(".git")).expect("create .git");
    fs::create_dir_all(source_dir.join("docs")).expect("create docs");
    fs::create_dir_all(source_dir.join("scripts")).expect("create scripts");
    fs::create_dir_all(source_dir.join("types")).expect("create types");
    fs::create_dir_all(source_dir.join("dist")).expect("create dist");
    fs::write(
        source_dir.join(".git").join("HEAD"),
        "ref: refs/heads/main\n",
    )
    .expect("write git");
    fs::write(source_dir.join("docs").join("notes.md"), "# Dev notes\n").expect("write docs");
    fs::write(source_dir.join("scripts").join("build.sh"), "#!/bin/sh\n").expect("write scripts");
    fs::write(source_dir.join("types").join("api.d.ts"), "export {};\n").expect("write types");
    fs::write(source_dir.join("dist").join("old.nomp"), b"zip").expect("write dist");

    // Plant a stale file in target vault plugin directory to verify pruning.
    let target_plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("live-demo");
    fs::create_dir_all(target_plugin_dir.join("ui")).expect("create pre-existing target");
    fs::write(
        target_plugin_dir.join("ui").join("stale.js"),
        "export const stale = true;\n",
    )
    .expect("write stale target file");

    let dev_out = run_cli([
        "strat-plugin",
        "dev",
        source_dir.to_str().expect("utf8"),
        "--vault",
        vault_dir.to_str().expect("utf8"),
        "--once",
        "--json",
    ]);
    assert_eq!(
        dev_out.exit_code, 0,
        "dev --once failed: stdout={} stderr={}",
        dev_out.stdout, dev_out.stderr
    );
    let dev_json = parse_json_stdout(&dev_out.stdout).expect("valid dev json");
    assert_eq!(dev_json["pluginId"], "live-demo");
    assert_eq!(dev_json["removedFiles"], 1);
    assert!(target_plugin_dir.join("plugin.nom").is_file());
    assert!(target_plugin_dir.join("ui").join("window.js").is_file());
    assert!(target_plugin_dir.join("ui").join("settings.js").is_file());
    assert!(target_plugin_dir.join("ui").join("window.css").is_file());
    assert!(target_plugin_dir
        .join("rulesets")
        .join("config.nom")
        .is_file());
    assert!(!target_plugin_dir.join("ui").join("stale.js").exists());
    assert!(!target_plugin_dir.join(".git").exists());
    assert!(!target_plugin_dir.join(".github").exists());
    assert!(!target_plugin_dir.join("docs").exists());
    assert!(!target_plugin_dir.join("tests").exists());
    assert!(!target_plugin_dir.join("scripts").exists());
    assert!(!target_plugin_dir.join("types").exists());
    assert!(!target_plugin_dir.join("dist").exists());
    assert!(!target_plugin_dir.join("jsconfig.json").exists());

    let mirrored_sha = compute_directory_package_sha256(&target_plugin_dir)
        .expect("compute mirrored package sha256");
    assert_eq!(
        dev_json["packageSha256"].as_str().expect("packageSha256"),
        mirrored_sha
    );

    // Second run with no changes must report 0 copied, 0 removed, all unchanged.
    let second_out = run_cli([
        "strat-plugin",
        "dev",
        source_dir.to_str().expect("utf8"),
        "--vault",
        vault_dir.to_str().expect("utf8"),
        "--once",
        "--json",
    ]);
    assert_eq!(second_out.exit_code, 0);
    let second_json = parse_json_stdout(&second_out.stdout).expect("valid second dev json");
    assert_eq!(second_json["copiedFiles"], 0);
    assert_eq!(second_json["removedFiles"], 0);
    assert_eq!(second_json["unchangedFiles"], dev_json["totalFiles"]);

    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn dev_once_refuses_symlinked_vault_plugin_target() {
    use std::os::unix::fs::symlink;

    let root = unique_temp_dir("dev-symlink-reject").expect("create temp dir");
    let source_dir = root.join("src-plugin");
    let vault_dir = root.join("vault");
    let outside_dir = root.join("outside");
    fs::create_dir_all(vault_dir.join(".stratomicon").join("plugins")).expect("create plugins dir");
    fs::create_dir_all(&outside_dir).expect("create outside dir");

    let init_out = run_cli([
        "strat-plugin",
        "init",
        "safe-dev",
        "--template",
        "declarative",
        "--dir",
        source_dir.to_str().expect("utf8"),
    ]);
    assert_eq!(init_out.exit_code, 0);

    symlink(
        &outside_dir,
        vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("safe-dev"),
    )
    .expect("create symlinked plugin target");

    let dev_out = run_cli([
        "strat-plugin",
        "dev",
        source_dir.to_str().expect("utf8"),
        "--vault",
        vault_dir.to_str().expect("utf8"),
        "--once",
    ]);
    assert_eq!(
        dev_out.exit_code, 1,
        "dev --once must refuse symlinked target inside vault"
    );
    assert!(!outside_dir.join("plugin.nom").exists());

    let _ = fs::remove_dir_all(&root);
}
