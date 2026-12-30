// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end integration tests for `strat-plugin` (`init`, `check`, `pack`, `inspect`, `dev`).

#![forbid(unsafe_code)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::Value;
use stratomicon_library::{is_valid_sha256_hex, sha256_hex};
use stratomicon_plugin::{compute_directory_package_sha256, NompArchive};
use stratomicon_plugin_cli::js_css_lint::lint_plugin_hygiene;
use stratomicon_plugin_cli::run_cli;

static CLI_TEST_COUNTER: AtomicU64 = AtomicU64::new(1);

const NODE_MANIFEST_LOADER_SCRIPT: &str = "\
import { pathToFileURL } from \"node:url\";\n\
const loaderPath = process.argv[1];\n\
const pluginDir = process.argv[2];\n\
const { loadPluginDescriptorFromDir } = await import(pathToFileURL(loaderPath).href);\n\
const loaded = loadPluginDescriptorFromDir(pluginDir);\n\
process.stdout.write(JSON.stringify({ descriptor: loaded.descriptor, schema: loaded.schema }));\n";

fn collect_bundled_plugin_dirs() -> Result<Vec<PathBuf>, std::io::Error> {
    let root = repo_root_dir();
    let mut dirs = Vec::new();
    for group in ["core", "examples"] {
        let group_dir = root.join("plugins").join(group);
        for entry_result in fs::read_dir(&group_dir)? {
            let entry = entry_result?;
            let path = entry.path();
            let entry_meta = fs::symlink_metadata(&path)?;
            if !entry_meta.is_dir() {
                continue;
            }
            let manifest_ok =
                fs::symlink_metadata(path.join("plugin.nom")).is_ok_and(|meta| meta.is_file());
            if manifest_ok {
                dirs.push(path);
            }
        }
    }
    dirs.sort();
    Ok(dirs)
}

fn error_codes_from_check_json(value: &Value) -> Vec<String> {
    value["errors"].as_array().map_or_default(|items| {
        items
            .iter()
            .filter_map(|item| item["code"].as_str().map(str::to_owned))
            .collect()
    })
}

fn examples_dir() -> PathBuf {
    repo_root_dir().join("plugins").join("examples")
}

fn invoke_sdk_manifest_loader(loader_path: &Path, plugin_dir: &Path) -> Result<Value, String> {
    let output = Command::new("node")
        .arg("--input-type=module")
        .arg("-e")
        .arg(NODE_MANIFEST_LOADER_SCRIPT)
        .arg("--")
        .arg(loader_path)
        .arg(plugin_dir)
        .output()
        .map_err(|error| format!("Failed to invoke node manifest loader: {error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "SDK manifest_loader.mjs failed for {}: {stderr}",
            plugin_dir.display()
        ));
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|error| format!("Invalid JSON from SDK manifest_loader.mjs: {error}"))
}

fn is_node_available() -> bool {
    Command::new("node")
        .arg("--version")
        .output()
        .is_ok_and(|output| output.status.success())
}

fn parse_json_stdout(stdout: &str) -> Result<Value, serde_json::Error> {
    serde_json::from_str(stdout)
}

fn repo_root_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
}

fn run_inspect_binary_json(plugin_dir: &Path) -> Result<Value, String> {
    let output = Command::new(env!("CARGO_BIN_EXE_strat-plugin"))
        .args(["inspect", "--json"])
        .arg(plugin_dir)
        .output()
        .map_err(|error| format!("Failed to invoke strat-plugin binary: {error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "strat-plugin inspect failed for {}: {stderr}",
            plugin_dir.display()
        ));
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|error| format!("Invalid JSON from strat-plugin inspect: {error}"))
}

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

    // 1. window-multi: disposable scope, tile visibility, settings.watch, createConfigForm, SDK & CI hints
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
    let multi_manifest =
        fs::read_to_string(multi_dir.join("plugin.nom")).expect("read window-multi plugin.nom");
    assert!(multi_manifest.contains("permissions settings:read settings:write file:read"));
    assert!(multi_manifest.contains("storage_bucket vault_shared"));
    assert!(!multi_manifest.contains("config:read"));
    assert!(!multi_manifest.contains("config:write"));
    assert!(!multi_manifest.contains("tier_policy"));
    assert!(!multi_manifest.contains("config_modules"));
    let multi_window_js =
        fs::read_to_string(multi_dir.join("ui").join("window.js")).expect("read window.js");
    assert!(multi_window_js.contains("createDisposableScope"));
    assert!(multi_window_js.contains("observeTileVisibility"));
    assert!(multi_window_js.contains("context.settings?.watch?.("));
    assert!(!multi_window_js.contains("context.config"));
    assert!(multi_window_js.contains("data-layout"));
    let multi_css =
        fs::read_to_string(multi_dir.join("ui").join("window.css")).expect("read window.css");
    let multi_config_ruleset =
        fs::read_to_string(multi_dir.join("rulesets").join("config.nom")).expect("read config.nom");
    for (label, content) in [
        ("window-multi ui/window.js", multi_window_js.as_str()),
        ("window-multi ui/window.css", multi_css.as_str()),
        (
            "window-multi rulesets/config.nom",
            multi_config_ruleset.as_str(),
        ),
    ] {
        let lower = content.to_ascii_lowercase();
        assert!(
            !lower.contains("density") && !lower.contains("comfortable"),
            "{label} must not emit retired density scaffolding"
        );
    }
    assert!(multi_css.contains("[data-layout=\"cards\"]"));
    assert!(multi_config_ruleset.contains("field layout {"));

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

    // 2. window-single: auto_form manifest metadata + reactive layout & lifecycle helpers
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
    assert!(single_manifest.contains("permissions settings:read settings:write file:read"));
    assert!(single_manifest.contains("storage_bucket device"));
    assert!(!single_manifest.contains("config:read"));
    assert!(!single_manifest.contains("config:write"));
    assert!(!single_manifest.contains("tier_policy"));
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
    assert_eq!(single_section["storageBucket"], "device");
    assert!(single_section["autoForm"].as_bool().unwrap_or(false));
    assert_eq!(single_section["settingsTitle"], "Demo single");
    assert_eq!(single_section["settingsOrder"], 50);

    let single_plugin_js =
        fs::read_to_string(single_dir.join("ui").join("plugin.js")).expect("read plugin.js");
    assert!(single_plugin_js.contains("createDisposableScope"));
    assert!(single_plugin_js.contains("observeTileVisibility"));
    assert!(single_plugin_js.contains("context.settings?.watch?.("));
    assert!(!single_plugin_js.contains("context.config"));
    assert!(single_plugin_js.contains("data-layout"));
    let single_css =
        fs::read_to_string(single_dir.join("ui").join("plugin.css")).expect("read plugin.css");
    let single_config_ruleset = fs::read_to_string(single_dir.join("rulesets").join("config.nom"))
        .expect("read config.nom");
    for (label, content) in [
        ("window-single ui/plugin.js", single_plugin_js.as_str()),
        ("window-single ui/plugin.css", single_css.as_str()),
        (
            "window-single rulesets/config.nom",
            single_config_ruleset.as_str(),
        ),
    ] {
        let lower = content.to_ascii_lowercase();
        assert!(
            !lower.contains("density") && !lower.contains("comfortable"),
            "{label} must not emit retired density scaffolding"
        );
    }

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
        ".bad { color: #ff0000; display: block !important; z-index: 9999; }\nhtml[data-density=\"compact\"] .bad { gap: 4px; }\n",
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
        "css_removed_host_density",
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

#[test]
fn check_hygiene_catches_repo_defects_wildcard_exports_and_unsafe_dom_assertions() {
    let root = unique_temp_dir("check-hygiene").expect("create temp dir");
    let plugin_dir = root.join("hygiene-demo");
    let dir_arg = plugin_dir.to_str().expect("utf8 path");

    let init_out = run_cli([
        "strat-plugin",
        "init",
        "hygiene-demo",
        "--template",
        "window-multi",
        "--dir",
        dir_arg,
    ]);
    assert_eq!(init_out.exit_code, 0, "init failed: {}", init_out.stderr);

    // Safe projected DOM assertions and rulesets/config.nom must pass cleanly.
    fs::write(
        plugin_dir.join("tests").join("safe.test.mjs"),
        "// SPDX-License-Identifier: GPL-3.0-or-later\n\
         // Copyright (C) 2026 Stratomicon Plugin Author\n\
         \n\
         import assert from \"node:assert/strict\";\n\
         \n\
         export function verifySafe(doc) {\n\
             assert.equal(doc.querySelector(\".card\") === null, true);\n\
             assert.strictEqual(doc.querySelector(\".card\")?.textContent, \"Title\");\n\
             assert.equal(doc.getElementById(\"root\")?.getAttribute(\"role\"), \"region\");\n\
             assert.ok(!doc.querySelector(\".missing\"));\n\
         }\n",
    )
    .expect("write safe test");
    fs::write(
        plugin_dir.join("ui").join("helper.js"),
        "export const helperValue = 1;\n",
    )
    .expect("write helper.js");

    let baseline_out = run_cli(["strat-plugin", "check", dir_arg, "--json"]);
    assert_eq!(
        baseline_out.exit_code, 0,
        "clean plugin with safe DOM assertions must pass: stdout={} stderr={}",
        baseline_out.stdout, baseline_out.stderr
    );

    // Introduce every Stage 8 hygiene defect plus wildcard export in ui/.
    fs::create_dir_all(plugin_dir.join("docs")).expect("create docs");
    fs::write(plugin_dir.join("committed.nomp"), b"fake-nomp").expect("write committed nomp");
    fs::write(plugin_dir.join("config.nom"), "NOM 1.0.0\n").expect("write stray config.nom");
    fs::write(
        plugin_dir.join("docs").join("crlf.md"),
        "Line one\r\nLine two\r\n",
    )
    .expect("write crlf.md");
    fs::write(
        plugin_dir.join("docs").join("bad-utf8.md"),
        [0xFF_u8, 0xFE_u8, b'\n'],
    )
    .expect("write bad-utf8.md");
    fs::write(plugin_dir.join("docs").join("no-eof.md"), "Missing newline")
        .expect("write no-eof.md");
    fs::write(
        plugin_dir.join("docs").join("multi-eof.md"),
        "Two blanks\n\n",
    )
    .expect("write multi-eof.md");
    fs::write(
        plugin_dir.join("docs").join("trailing.md"),
        "clean\nbad line   \nthird\t\n",
    )
    .expect("write trailing.md");
    fs::write(
        plugin_dir.join("ui").join("barrel.js"),
        "export * from \"./helper.js\";\n",
    )
    .expect("write barrel.js");
    fs::write(
        plugin_dir.join("tests").join("bad.test.mjs"),
        "// SPDX-License-Identifier: GPL-3.0-or-later\n\
         // Copyright (C) 2026 Stratomicon Plugin Author\n\
         \n\
         import assert from \"node:assert/strict\";\n\
         \n\
         export function verifyUnsafe(doc, el, root, btn, child) {\n\
             assert.equal(doc.querySelector(\".card\"), null);\n\
             assert.strictEqual(doc.getElementById(\"root\"), null);\n\
             assert.deepStrictEqual(doc.activeElement, btn);\n\
             assert.deepEqual(el.parentNode, root);\n\
             assert.equal(root.firstChild, child);\n\
             assert.equal(root.children[0], child);\n\
         }\n",
    )
    .expect("write bad.test.mjs");

    let check_out = run_cli(["strat-plugin", "check", dir_arg, "--json"]);
    assert_eq!(check_out.exit_code, 1);
    let check_json = parse_json_stdout(&check_out.stdout).expect("valid hygiene json");
    assert!(!check_json["ok"].as_bool().unwrap_or(true));
    let codes = error_codes_from_check_json(&check_json);
    for expected_code in [
        "hygiene_committed_nomp",
        "hygiene_stray_config_nom",
        "hygiene_crlf_line_ending",
        "hygiene_invalid_utf8",
        "hygiene_missing_eof_newline",
        "hygiene_multiple_eof_newlines",
        "hygiene_trailing_whitespace",
        "js_forbidden_wildcard_export",
        "hygiene_unsafe_dom_assert",
    ] {
        assert!(
            codes.iter().any(|code| code == expected_code),
            "expected error code `{expected_code}` in {codes:?}"
        );
    }

    let errors = check_json["errors"].as_array().expect("errors array");
    let trailing_diag = errors
        .iter()
        .find(|item| item["code"].as_str() == Some("hygiene_trailing_whitespace"))
        .expect("trailing whitespace diagnostic");
    assert_eq!(trailing_diag["path"], "docs/trailing.md");
    assert_eq!(trailing_diag["line"], 2);

    let unsafe_lines: Vec<u64> = errors
        .iter()
        .filter(|item| item["code"].as_str() == Some("hygiene_unsafe_dom_assert"))
        .filter_map(|item| item["line"].as_u64())
        .collect();
    assert_eq!(unsafe_lines, vec![7, 8, 9, 10, 11, 12]);
    assert!(
        errors
            .iter()
            .all(|item| item["path"].as_str() != Some("tests/safe.test.mjs")),
        "safe projected assertions in tests/safe.test.mjs must not emit diagnostics"
    );

    // All bundled Core and Example plugins must pass Stage 8 repository hygiene cleanly.
    let bundled = collect_bundled_plugin_dirs().expect("collect bundled plugins");
    assert!(
        bundled.len() >= 10,
        "expected bundled core and example plugins"
    );
    for bundled_dir in bundled {
        let hygiene_diags = lint_plugin_hygiene(&bundled_dir);
        assert!(
            hygiene_diags.is_empty(),
            "bundled plugin {} failed Stage 8 hygiene: {hygiene_diags:?}",
            bundled_dir.display()
        );
    }

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn dev_check_guard_preserves_last_valid_mirror_and_no_check_overrides() {
    let root = unique_temp_dir("dev-check-guard").expect("create temp dir");
    let source_dir = root.join("guarded-plugin");
    let vault_dir = root.join("vault");
    fs::create_dir_all(&vault_dir).expect("create vault");

    let init_out = run_cli([
        "strat-plugin",
        "init",
        "guarded-demo",
        "--template",
        "window-multi",
        "--dir",
        source_dir.to_str().expect("utf8"),
    ]);
    assert_eq!(init_out.exit_code, 0, "init failed: {}", init_out.stderr);

    let initial_dev = run_cli([
        "strat-plugin",
        "dev",
        source_dir.to_str().expect("utf8"),
        "--vault",
        vault_dir.to_str().expect("utf8"),
        "--once",
        "--json",
    ]);
    assert_eq!(
        initial_dev.exit_code, 0,
        "initial dev --once failed: {}",
        initial_dev.stderr
    );
    let target_plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("guarded-demo");
    let valid_css_before =
        fs::read_to_string(target_plugin_dir.join("ui").join("window.css")).expect("read css");
    let valid_js_before =
        fs::read_to_string(target_plugin_dir.join("ui").join("window.js")).expect("read js");
    let valid_sha_before =
        compute_directory_package_sha256(&target_plugin_dir).expect("compute valid sha");

    // Introduce CSS and JS lint defects while keeping plugin.nom valid.
    let broken_css = ".broken { color: #ff00aa; }\n";
    let broken_js = "export function activate(ctx) { ctx.container.innerHTML = \"<b>bad</b>\"; }\n";
    fs::write(source_dir.join("ui").join("window.css"), broken_css).expect("write broken css");
    fs::write(source_dir.join("ui").join("window.js"), broken_js).expect("write broken js");

    // Default `--check` must refuse to overwrite the last valid mirrored vault copy.
    let blocked_dev = run_cli([
        "strat-plugin",
        "dev",
        source_dir.to_str().expect("utf8"),
        "--vault",
        vault_dir.to_str().expect("utf8"),
        "--once",
    ]);
    assert_eq!(
        blocked_dev.exit_code, 1,
        "default dev --check must reject broken plugin edits"
    );
    assert!(
        blocked_dev.stderr.contains("Plugin check failed"),
        "expected check failure summary in stderr, got: {}",
        blocked_dev.stderr
    );
    assert_eq!(
        fs::read_to_string(target_plugin_dir.join("ui").join("window.css")).expect("read css"),
        valid_css_before
    );
    assert_eq!(
        fs::read_to_string(target_plugin_dir.join("ui").join("window.js")).expect("read js"),
        valid_js_before
    );
    assert_eq!(
        compute_directory_package_sha256(&target_plugin_dir).expect("recompute valid sha"),
        valid_sha_before
    );

    // Explicit `--no-check` bypasses static lint checks when the manifest is valid.
    let override_dev = run_cli([
        "strat-plugin",
        "dev",
        source_dir.to_str().expect("utf8"),
        "--vault",
        vault_dir.to_str().expect("utf8"),
        "--once",
        "--no-check",
        "--json",
    ]);
    assert_eq!(
        override_dev.exit_code, 0,
        "dev --no-check must mirror manifest-valid edits: {}",
        override_dev.stderr
    );
    assert_eq!(
        fs::read_to_string(target_plugin_dir.join("ui").join("window.css")).expect("read css"),
        broken_css
    );
    assert_eq!(
        fs::read_to_string(target_plugin_dir.join("ui").join("window.js")).expect("read js"),
        broken_js
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn inspect_json_matches_sdk_manifest_loader_across_bundled_plugins() {
    if !is_node_available() {
        return;
    }

    let loader_path = repo_root_dir()
        .join("sdk")
        .join("plugin-test-host")
        .join("manifest_loader.mjs");
    let bundled_dirs = collect_bundled_plugin_dirs().expect("collect bundled plugin dirs");
    assert!(
        bundled_dirs.len() >= 10,
        "expected at least 10 bundled core and example plugins, found {}",
        bundled_dirs.len()
    );

    for plugin_dir in bundled_dirs {
        let label = plugin_dir.display().to_string();
        let rust_report = run_inspect_binary_json(&plugin_dir).expect("strat-plugin inspect");
        let js_payload =
            invoke_sdk_manifest_loader(&loader_path, &plugin_dir).expect("sdk manifest_loader");

        let rust_manifest = &rust_report["manifest"];
        let js_desc = &js_payload["descriptor"];
        let js_schema = &js_payload["schema"];

        assert_eq!(js_desc["id"], rust_manifest["id"], "id for {label}");
        assert_eq!(
            js_desc["version"], rust_manifest["version"],
            "version for {label}"
        );
        assert_eq!(
            js_desc["origin"], rust_manifest["origin"],
            "origin for {label}"
        );
        assert_eq!(
            js_desc["permissions"], rust_manifest["permissions"],
            "permissions for {label}"
        );

        let rust_sha = rust_report["packageSha256"]
            .as_str()
            .expect("rust packageSha256");
        let js_sha = js_desc["packageSha256"].as_str().expect("js packageSha256");
        assert!(
            is_valid_sha256_hex(rust_sha),
            "invalid rust packageSha256 for {label}"
        );
        assert!(
            is_valid_sha256_hex(js_sha),
            "invalid js packageSha256 for {label}"
        );
        assert_eq!(js_sha, rust_sha, "packageSha256 mismatch for {label}");

        let rust_slots = rust_manifest["uiSlots"].as_array().expect("rust uiSlots");
        let js_slots = js_desc["uiSlots"].as_array().expect("js uiSlots");
        assert_eq!(
            js_slots.len(),
            rust_slots.len(),
            "uiSlots count mismatch for {label}"
        );
        for (rust_slot, js_slot) in rust_slots.iter().zip(js_slots.iter()) {
            assert_eq!(js_slot["id"], rust_slot["id"], "uiSlot.id for {label}");
            assert_eq!(
                js_slot["region"], rust_slot["region"],
                "uiSlot.region for {label}"
            );
            assert_eq!(
                js_slot["title"], rust_slot["title"],
                "uiSlot.title for {label}"
            );
            assert_eq!(
                js_slot.get("entry").and_then(Value::as_str),
                rust_slot.get("entry").and_then(Value::as_str),
                "uiSlot.entry for {label}"
            );
            assert_eq!(
                js_slot.get("styles").and_then(Value::as_str),
                rust_slot.get("styles").and_then(Value::as_str),
                "uiSlot.styles for {label}"
            );
            assert_eq!(
                js_slot["windowMode"].as_str(),
                rust_slot["windowMode"].as_str(),
                "uiSlot.windowMode for {label}"
            );
        }

        let rust_sections = rust_manifest["configSections"]
            .as_array()
            .expect("rust configSections");
        let js_sections = js_desc["configSections"]
            .as_array()
            .expect("js configSections");
        assert_eq!(
            js_sections.len(),
            rust_sections.len(),
            "configSections count mismatch for {label}"
        );
        for (rust_sec, js_sec) in rust_sections.iter().zip(js_sections.iter()) {
            assert_eq!(
                js_sec["section"], rust_sec["section"],
                "configSection.section for {label}"
            );
            assert_eq!(
                js_sec["storageBucket"], rust_sec["storageBucket"],
                "configSection.storageBucket for {label}"
            );
            assert_eq!(
                js_sec["autoForm"], rust_sec["autoForm"],
                "configSection.autoForm for {label}"
            );
            assert_eq!(
                js_sec["settingsTitle"], rust_sec["settingsTitle"],
                "configSection.settingsTitle for {label}"
            );
            assert_eq!(
                js_sec["settingsOrder"], rust_sec["settingsOrder"],
                "configSection.settingsOrder for {label}"
            );
        }

        let rust_block_handlers = rust_manifest["blockHandlers"]
            .as_array()
            .expect("rust blockHandlers");
        let js_block_handlers = js_desc["blockHandlers"]
            .as_array()
            .expect("js blockHandlers");
        assert_eq!(
            js_block_handlers.len(),
            rust_block_handlers.len(),
            "blockHandlers count mismatch for {label}"
        );
        for (rust_handler, js_handler) in rust_block_handlers.iter().zip(js_block_handlers.iter()) {
            assert_eq!(
                js_handler["directive"], rust_handler["directive"],
                "blockHandler.directive for {label}"
            );
            assert_eq!(
                js_handler["tagName"], rust_handler["tagName"],
                "blockHandler.tagName for {label}"
            );
            assert_eq!(
                js_handler["priority"], rust_handler["priority"],
                "blockHandler.priority for {label}"
            );
            assert_eq!(
                js_handler["appliesTo"], rust_handler["appliesTo"],
                "blockHandler.appliesTo for {label}"
            );
        }

        let rust_entity_handlers = rust_manifest["entityHandlers"]
            .as_array()
            .expect("rust entityHandlers");
        let js_entity_handlers = js_desc["entityHandlers"]
            .as_array()
            .expect("js entityHandlers");
        assert_eq!(
            js_entity_handlers.len(),
            rust_entity_handlers.len(),
            "entityHandlers count mismatch for {label}"
        );
        for (rust_handler, js_handler) in rust_entity_handlers.iter().zip(js_entity_handlers.iter())
        {
            assert_eq!(
                js_handler["directive"], rust_handler["directive"],
                "entityHandler.directive for {label}"
            );
            assert_eq!(
                js_handler["tagName"], rust_handler["tagName"],
                "entityHandler.tagName for {label}"
            );
            assert_eq!(
                js_handler["priority"], rust_handler["priority"],
                "entityHandler.priority for {label}"
            );
        }

        let rust_file_handlers = rust_manifest["fileHandlers"]
            .as_array()
            .expect("rust fileHandlers");
        let js_file_handlers = js_desc["fileHandlers"].as_array().expect("js fileHandlers");
        assert_eq!(
            js_file_handlers.len(),
            rust_file_handlers.len(),
            "fileHandlers count mismatch for {label}"
        );
        for (rust_handler, js_handler) in rust_file_handlers.iter().zip(js_file_handlers.iter()) {
            assert_eq!(
                js_handler["extensions"], rust_handler["extensions"],
                "fileHandler.extensions for {label}"
            );
            assert_eq!(
                js_handler["mimeTypes"], rust_handler["mimeTypes"],
                "fileHandler.mimeTypes for {label}"
            );
            assert_eq!(
                js_handler["mode"], rust_handler["mode"],
                "fileHandler.mode for {label}"
            );
            assert_eq!(
                js_handler["priority"], rust_handler["priority"],
                "fileHandler.priority for {label}"
            );
            assert_eq!(
                js_handler.get("windowSlot").and_then(Value::as_str),
                rust_handler.get("windowSlot").and_then(Value::as_str),
                "fileHandler.windowSlot for {label}"
            );
        }

        let rust_rulesets_count = rust_report["rulesets"]
            .as_array()
            .expect("rust rulesets")
            .len();
        let rust_manifest_rulesets_count = rust_manifest["rulesets"]
            .as_array()
            .expect("rust manifest.rulesets")
            .len();
        let js_desc_rulesets_count = js_desc["rulesets"]
            .as_array()
            .expect("js descriptor.rulesets")
            .len();
        let js_schema_rulesets_count = js_schema["rulesets"]
            .as_array()
            .expect("js schema.rulesets")
            .len();
        assert_eq!(
            js_desc_rulesets_count, rust_rulesets_count,
            "descriptor.rulesets count mismatch for {label}"
        );
        assert_eq!(
            js_schema_rulesets_count, rust_manifest_rulesets_count,
            "schema.rulesets count mismatch for {label}"
        );
    }
}
