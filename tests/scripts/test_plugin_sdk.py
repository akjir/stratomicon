# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Regression tests for plugin-api-contract sync, deterministic Dev SDK tarball builds,
and standalone isolated external-plugin verification strictly against an extracted SDK."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import pathlib
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

from tests.scripts.shell_helpers import resolve_bash_executable

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
SYNC_SCRIPT = REPO_ROOT / "scripts" / "sync-plugin-api.py"
SYNC_API_OVERVIEW_SCRIPT = REPO_ROOT / "scripts" / "sync-api-overview.py"
BUILD_SDK_SCRIPT = REPO_ROOT / "scripts" / "build-plugin-sdk.sh"
HYGIENE_SCRIPT = REPO_ROOT / "sdk" / "tools" / "check-plugin-hygiene.py"


def load_sync_plugin_api_module():
    """Loads scripts/sync-plugin-api.py directly for declaration parser unit tests."""
    spec = importlib.util.spec_from_file_location("stratomicon_sync_plugin_api_unit", SYNC_SCRIPT)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load {SYNC_SCRIPT}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SYNC_PLUGIN_API = load_sync_plugin_api_module()
EXAMPLE_PLUGIN_DIRS = (
    REPO_ROOT / "plugins" / "examples" / "mock-external",
    REPO_ROOT / "plugins" / "examples" / "task-tracker",
)


class PluginDevSdkTests(unittest.TestCase):
    """Validates sync-plugin-api.py, build-plugin-sdk.sh determinism, and isolated SDK usage."""

    def test_sync_plugin_api_check_passes(self) -> None:
        result = subprocess.run(
            [sys.executable, "-B", str(SYNC_SCRIPT), "--check"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=False,
        )
        self.assertEqual(
            result.returncode,
            0,
            f"sync-plugin-api.py --check failed:\nstdout:\n{result.stdout}\nstderr:\n{result.stderr}",
        )

    def test_build_sdk_is_deterministic_and_runs_standalone_outside_repo(self) -> None:
        bash = resolve_bash_executable()
        if not bash:
            self.skipTest("bash executable not available")

        with tempfile.TemporaryDirectory(prefix="stratomicon-sdk-e2e-") as tmp_dir:
            tmp_root = pathlib.Path(tmp_dir)
            out_one = tmp_root / "out1"
            out_two = tmp_root / "out2"

            for out_dir in (out_one, out_two):
                build = subprocess.run(
                    [bash, str(BUILD_SDK_SCRIPT), "--version", "0.99.0", "--out-dir", str(out_dir)],
                    cwd=str(REPO_ROOT),
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    timeout=60,
                    check=False,
                )
                self.assertEqual(
                    build.returncode,
                    0,
                    f"build-plugin-sdk.sh failed:\nstdout:\n{build.stdout}\nstderr:\n{build.stderr}",
                )

            tar_one = out_one / "stratomicon-plugin-sdk-0.99.0.tar.gz"
            tar_two = out_two / "stratomicon-plugin-sdk-0.99.0.tar.gz"
            sha_one = out_one / "stratomicon-plugin-sdk-0.99.0.tar.gz.sha256"

            self.assertTrue(tar_one.is_file(), "First SDK tarball missing")
            self.assertTrue(tar_two.is_file(), "Second SDK tarball missing")
            self.assertTrue(sha_one.is_file(), "SDK .sha256 checksum missing")

            bytes_one = tar_one.read_bytes()
            bytes_two = tar_two.read_bytes()
            self.assertEqual(
                bytes_one,
                bytes_two,
                "SDK tarball must be byte-for-byte reproducible across builds",
            )
            expected_digest = hashlib.sha256(bytes_one).hexdigest()
            self.assertEqual(
                sha_one.read_text(encoding="utf-8").strip(),
                f"{expected_digest}  stratomicon-plugin-sdk-0.99.0.tar.gz",
            )

            # Extract tarball into an isolated temp directory outside the Stratomicon repo.
            extract_root = tmp_root / "extracted"
            extract_root.mkdir()
            with tarfile.open(tar_one, "r:gz") as archive:
                archive.extractall(path=extract_root, filter="data")

            sdk_dir = extract_root / "stratomicon-plugin-sdk-0.99.0"
            manifest = json.loads((sdk_dir / "sdk-manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["sdkVersion"], "0.99.0")
            self.assertEqual(manifest["pluginSpecVersion"], "0.5.0")
            self.assertEqual(manifest["uiKitVersion"], "1.0.0")
            self.assertTrue((sdk_dir / "types" / "stratomicon-plugin-sdk.d.ts").is_file())
            self.assertTrue((sdk_dir / "test-host" / "index.mjs").is_file())
            self.assertTrue((sdk_dir / "tools" / "check-plugin-hygiene.py").is_file())

            # Create a completely standalone external plugin workspace outside the repo.
            plugin_dir = tmp_root / "standalone-plugin"
            (plugin_dir / "ui").mkdir(parents=True)
            (plugin_dir / "tests").mkdir(parents=True)

            (plugin_dir / "plugin.nom").write_text(
                "\n".join(
                    [
                        "NOM 1.0.0",
                        "",
                        "plugin 8sDkTeSt01 2026-12-30T00:00:00Z {",
                        "    plugin_spec 0.5.0",
                        "    id sdk-demo",
                        '    name "SDK demo plugin"',
                        "    version 0.1.0",
                        "    origin external",
                        "    permissions settings:read settings:write",
                        "",
                        "    ui ui-main 2026-12-30T00:00:00Z {",
                        '        entry "ui/sdk-demo.js"',
                        '        styles "ui/sdk-demo.css"',
                        "    }",
                        "",
                        "    ui_slot slot-main 2026-12-30T00:00:00Z {",
                        "        id main",
                        "        region window",
                        '        title "SDK demo"',
                        "        icon plug",
                        "        window_mode multi",
                        "        order 60",
                        "    }",
                        "}",
                        "",
                    ]
                ),
                encoding="utf-8",
                newline="\n",
            )
            (plugin_dir / "ui" / "sdk-demo.css").write_text(
                ".sdk-demo-root { color: var(--text); background: var(--surface); }\n",
                encoding="utf-8",
                newline="\n",
            )
            (plugin_dir / "ui" / "sdk-demo.js").write_text(
                "\n".join(
                    [
                        "// SPDX-License-Identifier: GPL-3.0-or-later",
                        "// Copyright (C) 2026 Example Author",
                        "",
                        "/**",
                        " * @param {Readonly<ShellPluginContext>} context",
                        " */",
                        "export async function activate(context) {",
                        "    const { documentObject, shell, ui } = context;",
                        '    const disposeSlot = shell.mountWindowSlot("main", ({ container, windowShell }) => {',
                        '        windowShell.setTitle("SDK demo live");',
                        "        const badge = ui.components.createBadge(documentObject, {",
                        '            label: "Standalone SDK OK",',
                        '            tone: "success",',
                        "        });",
                        "        const root = ui.components.createSurface(documentObject, {",
                        "            children: [badge],",
                        '            className: "sdk-demo-root",',
                        '            plane: "workspace",',
                        "        });",
                        "        container.replaceChildren(root);",
                        "        return () => container.replaceChildren();",
                        "    });",
                        "    return { dispose: disposeSlot };",
                        "}",
                        "",
                    ]
                ),
                encoding="utf-8",
                newline="\n",
            )
            (plugin_dir / "jsconfig.json").write_text(
                json.dumps(
                    {
                        "compilerOptions": {
                            "allowJs": True,
                            "checkJs": True,
                            "lib": ["ES2022", "DOM", "DOM.Iterable"],
                            "module": "ES2022",
                            "noEmit": True,
                            "strictNullChecks": True,
                            "target": "ES2022",
                        },
                        "include": [
                            str((sdk_dir / "types" / "stratomicon-plugin-sdk.d.ts").as_posix()),
                            "ui/**/*.js",
                        ],
                    },
                    indent=2,
                )
                + "\n",
                encoding="utf-8",
                newline="\n",
            )

            test_host_entry = (sdk_dir / "test-host" / "index.mjs").as_uri()
            (plugin_dir / "tests" / "sdk_demo.test.mjs").write_text(
                "\n".join(
                    [
                        'import assert from "node:assert/strict";',
                        'import test from "node:test";',
                        f'import {{ createPluginTestHost }} from "{test_host_entry}";',
                        "",
                        'test("standalone plugin boots against extracted Stratomicon Dev SDK", async (t) => {',
                        "    const host = await createPluginTestHost({",
                        f"        pluginDir: {json.dumps(str(plugin_dir))},",
                        "        testContext: t,",
                        "    });",
                        '    assert.equal(host.descriptor.id, "sdk-demo");',
                        '    assert.equal(typeof host.mountNomBlock, "function");',
                        '    assert.equal(typeof host.mountNomEntity, "function");',
                        '    assert.equal(typeof host.mountFileHandler, "function");',
                        '    assert.equal(typeof host.openSettings, "function");',
                        '    const win = await host.mountWindow("main");',
                        "    assert.equal(Boolean(win.container), true);",
                        '    assert.equal(win.container.textContent.includes("Standalone SDK OK"), true);',
                        "    await win.close();",
                        "    await host.dispose();",
                        "});",
                        "",
                    ]
                ),
                encoding="utf-8",
                newline="\n",
            )

            # 1. Portable hygiene tool passes cleanly.
            hygiene = subprocess.run(
                [sys.executable, "-B", str(sdk_dir / "tools" / "check-plugin-hygiene.py"), str(plugin_dir)],
                cwd=str(plugin_dir),
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=30,
                check=False,
            )
            self.assertEqual(
                hygiene.returncode,
                0,
                f"check-plugin-hygiene.py failed:\n{hygiene.stdout}\n{hygiene.stderr}",
            )

            # 2. tsc --noEmit compiles plugin JS cleanly against extracted SDK .d.ts (if tsc installed).
            tsc_bin = shutil.which("tsc")
            if tsc_bin:
                tsc = subprocess.run(
                    [tsc_bin, "--noEmit", "-p", str(plugin_dir / "jsconfig.json")],
                    cwd=str(plugin_dir),
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    timeout=30,
                    check=False,
                )
                self.assertEqual(
                    tsc.returncode,
                    0,
                    f"Standalone tsc against extracted SDK failed:\n{tsc.stdout}\n{tsc.stderr}",
                )

            # 3. node --test executes createPluginTestHost strictly from extracted SDK outside repo.
            node_bin = shutil.which("node")
            if node_bin:
                node_test = subprocess.run(
                    [
                        node_bin,
                        "--test",
                        "--test-force-exit",
                        "--test-timeout=30000",
                        str(plugin_dir / "tests" / "sdk_demo.test.mjs"),
                    ],
                    cwd=str(plugin_dir),
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    timeout=45,
                    check=False,
                )
                self.assertEqual(
                    node_test.returncode,
                    0,
                    f"Standalone node --test against extracted SDK failed:\n{node_test.stdout}\n{node_test.stderr}",
                )

    def test_hygiene_checker_passes_on_bundled_example_plugins(self) -> None:
        for plugin_dir in EXAMPLE_PLUGIN_DIRS:
            self.assertTrue(plugin_dir.is_dir(), f"Missing bundled example plugin: {plugin_dir}")
            result = subprocess.run(
                [sys.executable, "-B", str(HYGIENE_SCRIPT), str(plugin_dir)],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=30,
                check=False,
            )
            self.assertEqual(
                result.returncode,
                0,
                f"check-plugin-hygiene.py failed on {plugin_dir.name}:\n{result.stdout}\n{result.stderr}",
            )

    def test_sync_api_overview_check_passes(self) -> None:
        result = subprocess.run(
            [sys.executable, "-B", str(SYNC_API_OVERVIEW_SCRIPT), "--check"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=False,
        )
        self.assertEqual(
            result.returncode,
            0,
            f"sync-api-overview.py --check failed:\nstdout:\n{result.stdout}\nstderr:\n{result.stderr}",
        )

    def test_dts_parser_preserves_urls_with_double_slash_and_strips_core_only_jsdoc(self) -> None:
        dts_sample = (
            'type EndpointScheme = "https://example.com/api";\n'
            'interface UrlHolder {\n'
            '    baseUrl: "https://stratomicon.local/v1"; // trailing comment\n'
            '}\n'
        )
        parsed = dict(SYNC_PLUGIN_API._parse_dts_declarations(dts_sample))
        self.assertIn("EndpointScheme", parsed)
        self.assertIn('"https://example.com/api";', parsed["EndpointScheme"])
        self.assertIn("UrlHolder", parsed)
        self.assertIn('"https://stratomicon.local/v1";', parsed["UrlHolder"])

        shell_api_block = "\n".join(
            [
                "/** Public shell API. */",
                "interface ShellPluginApi {",
                "    /** Core-only diagnostics reset. */",
                "    clearBridgeDiagnostics?: () => boolean;",
                "    /** Kept public close method. */",
                "    closeSettings: () => void;",
                "    /**",
                "     * Core-only multi-line JSDoc.",
                "     */",
                "    nomViews: Readonly<ShellNomViewsApi>;",
                "    /** Kept public notify method. */",
                "    notify: (message: string) => void;",
                "}",
            ]
        )
        stripped = SYNC_PLUGIN_API._strip_core_only_shell_members(shell_api_block)
        self.assertNotIn("Core-only diagnostics reset", stripped)
        self.assertNotIn("clearBridgeDiagnostics", stripped)
        self.assertNotIn("Core-only multi-line JSDoc", stripped)
        self.assertNotIn("nomViews", stripped)
        self.assertIn("Kept public close method", stripped)
        self.assertIn("closeSettings", stripped)
        self.assertIn("Kept public notify method", stripped)
        self.assertIn("notify", stripped)

    def test_hygiene_checker_catches_url_in_string_sink_bypass_and_uppercase_forbidden_files(
        self,
    ) -> None:
        spec = importlib.util.spec_from_file_location(
            "stratomicon_check_plugin_hygiene_unit", HYGIENE_SCRIPT
        )
        assert spec is not None and spec.loader is not None
        hygiene_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(hygiene_mod)

        with tempfile.TemporaryDirectory(prefix="stratomicon-hygiene-bypass-") as tmp_dir:
            plugin_dir = pathlib.Path(tmp_dir)
            (plugin_dir / "ui").mkdir(parents=True)
            (plugin_dir / "tests").mkdir(parents=True)
            (plugin_dir / "plugin.nom").write_text(
                "NOM 1.0.0\n\nplugin 8hYgTeSt01 2026-12-31T00:00:00Z {\n"
                "    plugin_spec 0.5.0\n"
                "    id hygiene-test\n"
                '    name "Hygiene test"\n'
                "    version 0.1.0\n"
                "    origin external\n"
                "}\n",
                encoding="utf-8",
                newline="\n",
            )
            (plugin_dir / "ui" / "url_bypass.js").write_text(
                'const url = "https://example.com"; el.innerHTML = "<b>xss</b>";\n',
                encoding="utf-8",
                newline="\n",
            )
            (plugin_dir / "ui" / "block_str_bypass.js").write_text(
                'const open = "/*"; el.outerHTML = "<b>xss</b>"; const close = "*/";\n',
                encoding="utf-8",
                newline="\n",
            )
            (plugin_dir / "ui" / "regex_bypass.js").write_text(
                "const pattern = /https:\\/\\//g; eval('1+1');\n",
                encoding="utf-8",
                newline="\n",
            )
            (plugin_dir / "ui" / "clean_comments.js").write_text(
                "// safe comment: el.innerHTML = 'ok';\n"
                "/* safe block: eval('ok'); */\n"
                "const ratio = a / b; // division followed by el.innerHTML = 'ok'\n"
                "export const value = ratio;\n",
                encoding="utf-8",
                newline="\n",
            )
            (plugin_dir / "tests" / "url_assert_bypass.test.mjs").write_text(
                'const endpoint = "https://example.com"; assert.equal(doc.querySelector("#a"), null);\n',
                encoding="utf-8",
                newline="\n",
            )
            (plugin_dir / "SETTINGS.NOM").write_text("NOM 1.0.0\n", encoding="utf-8", newline="\n")
            (plugin_dir / "Config.NOM").write_text("NOM 1.0.0\n", encoding="utf-8", newline="\n")
            (plugin_dir / "Archive.NOMP").write_bytes(b"PK")

            errors = hygiene_mod.check_plugin_directory(plugin_dir)
            joined = "\n".join(errors)
            self.assertIn("ui/url_bypass.js: forbidden HTML sink", joined)
            self.assertIn("ui/block_str_bypass.js: forbidden HTML sink", joined)
            self.assertIn("ui/regex_bypass.js: forbidden dynamic eval()", joined)
            self.assertNotIn("ui/clean_comments.js", joined)
            self.assertIn(
                "tests/url_assert_bypass.test.mjs: unsafe node:assert/strict equality check on DOM node",
                joined,
            )
            self.assertIn("SETTINGS.NOM: local SETTINGS.NOM outside rulesets/", joined)
            self.assertIn("Config.NOM: local Config.NOM outside rulesets/", joined)
            self.assertIn("Archive.NOMP: packaged .nomp artifact", joined)


if __name__ == "__main__":
    unittest.main()
