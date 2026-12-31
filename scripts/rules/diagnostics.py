# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Self-explaining rule codes and structured JSON diagnostic formatting for check-rules.py."""

from __future__ import annotations

import json
import re
import sys

sys.dont_write_bytecode = True

RULE_EXPLANATIONS: dict[str, dict[str, str]] = {
    "FE-LAYER-001": {
        "title": "Frontend domain folder layout and unidirectional layer DAG",
        "rationale": (
            "frontend/ enforces an acyclic layer hierarchy: stratomicon-ui and transport are "
            "leaf layers; shared depends only on transport; declarative depends only on "
            "stratomicon-ui; tiling depends only on shared; views depends on shared and "
            "stratomicon-ui; plugin-host depends on shared, stratomicon-ui, and transport; "
            "shell orchestrates domain folders without importing transport directly; only "
            "app.js stays at frontend/ root."
        ),
        "fix": (
            "Move shared logic to a lower permitted layer, inject higher-layer callbacks "
            "from frontend/shell/, or fix the relative import path inside frontend/."
        ),
    },
    "API-CONTRACT-001": {
        "title": "Core API contract parity across Rust, HTTP/MCP, frontend, and docs",
        "rationale": (
            "docs/contracts/api-contract.json is the authoritative contract for CoreBridge "
            "methods, Tauri commands and registrations, axum HTTP routes, MCP tool schemas "
            "and dispatch arms, frontend transport executors, runtime_transport.d.ts, and "
            "generated docs/contracts/api-overview.md."
        ),
        "fix": (
            "Align docs/contracts/api-contract.json with the Rust/JS/TS transport surfaces, "
            "then run: python3 scripts/sync-api-overview.py --write"
        ),
    },
    "PLUGIN-CONTRACT-001": {
        "title": "Plugin host API contract parity across sandbox runtime and SDK types",
        "rationale": (
            "docs/contracts/plugin-api-contract.json defines the frozen 1:1 surface of "
            "windowShell, sandboxContext, and context.ui across frontend/plugin-host/, "
            "frontend/stratomicon-ui/, docs/contracts/plugin-api-overview.md, and "
            "sdk/types/stratomicon-plugin-sdk.d.ts."
        ),
        "fix": (
            "Align docs/contracts/plugin-api-contract.json with sandbox_window_shell.js, "
            "sandbox_context.js, and frontend/stratomicon-ui/index.js, then run: "
            "python3 scripts/sync-plugin-api.py --write"
        ),
    },
    "VER-MATRIX-001": {
        "title": "Crates, plugins, specs version matrix and companion mirror parity",
        "rationale": (
            "docs/codebase-map.md Sec 1.2 must match live Cargo.toml, plugins/**/plugin.nom, "
            "and docs/specs/*.md versions 1:1, together with tauri.conf.json, "
            "frontend/index.html, frontend/views/vault.js, README.md, build.rs allowlist, "
            "and PDF WASM abi.rs."
        ),
        "fix": (
            "Run python3 scripts/bump-versions.py at commit/merge time (or preview with "
            "--dry-run), or synchronize docs/codebase-map.md Sec 1.2 and companion mirrors."
        ),
    },
    "SVG-MATRIX-001": {
        "title": "Documentation SVG safety, embedding, and ownership matrix parity",
        "rationale": (
            "Every docs/assets/*.svg must declare positive viewBox, role=\"img\", <title>, "
            "and <desc>, contain zero active <script>/foreignObject/on*/remote URLs, be "
            "embedded in docs/**/*.md, and stay listed 1:1 in docs/codebase-map.md Sec 1.1 "
            "and docs/spec-governance.md."
        ),
        "fix": (
            "Fix SVG XML/a11y attributes, embed the diagram via ![...](...) in its owning "
            "doc, and update docs/codebase-map.md Sec 1.1 and docs/spec-governance.md."
        ),
    },
    "HYGIENE-EOL": {
        "title": "Line endings, final EOF newline, and trailing whitespace hygiene",
        "rationale": (
            "All non-vendored workspace text files must use LF (\\n) line endings, end with "
            "a single trailing newline, and contain zero trailing spaces or tabs."
        ),
        "fix": (
            "Convert CRLF to LF, append a single trailing newline, and strip trailing "
            "whitespace from affected lines."
        ),
    },
    "HYGIENE-SPDX": {
        "title": "Mandatory 2-line GPL-3.0-or-later SPDX file header (P-LICENSE-HEADER)",
        "rationale": (
            "Every non-vendored .rs, .js, .mjs, .ts, .kt, .sh, and .py file must start with "
            "the 2-line SPDX GPL-3.0-or-later and Copyright (C) 2026 Stefan Stark header "
            "followed by a blank line (immediately after any #! shebang)."
        ),
        "fix": (
            "Prepend '// SPDX-License-Identifier: GPL-3.0-or-later' and "
            "'// Copyright (C) 2026 Stefan Stark' (or '#' for .py/.sh after shebang) plus "
            "one blank line."
        ),
    },
    "RUST-CFG-001": {
        "title": "Cross-OS cfg gating for Rust test helpers and OS-specific imports",
        "rationale": (
            "Ungated test helpers reachable only on one OS fail Windows or Linux CI with "
            "dead_code under -D warnings, and ungated std::os::{unix,linux,windows}::* "
            "imports break compilation on the opposite platform."
        ),
        "fix": (
            "Gate the helper, item, or import with matching #[cfg(unix)], #[cfg(windows)], "
            "or #[cfg(target_os = \"...\")], or add a cross-platform caller."
        ),
    },
    "RUST-CYCLE-001": {
        "title": "Acyclic internal Rust module dependency DAG (P-ACYCLIC-DAG)",
        "rationale": (
            "Every crate must maintain 0 circular strongly connected components among its "
            "internal crate::, self::, and super:: module dependencies."
        ),
        "fix": (
            "Extract shared types or pure helpers into a lower-rank submodule that both "
            "participating modules import without forming a cycle."
        ),
    },
    "JS-CYCLE-001": {
        "title": "Acyclic ES-module import DAG across frontend and Core plugins",
        "rationale": (
            "Circular ES-module imports cause fragile initialization order and violate "
            "Stratomicon unidirectional data flow."
        ),
        "fix": (
            "Extract shared state/helpers into a lower-layer leaf module or inject "
            "callbacks during initialization to break the import cycle."
        ),
    },
    "CROSS-OS-001": {
        "title": "Windows and Linux portability for Rust, scripts, and frontend tests",
        "rationale": (
            "Prevents Windows CI and runtime failures from canonical vs raw path compares, "
            "POSIX paths/file:/// URLs, ungated Unix commands or HOME env vars, NTFS "
            "case collisions or forbidden filenames, non-atomic temp dir helpers, CRLF "
            "Python writes, bare bash/python3 calls, and URL.pathname drive prefixes."
        ),
        "fix": (
            "Canonicalize both sides in path assertions, normalize VaultPath slashes, use "
            "AtomicU64::fetch_add in temp helpers, gate Unix-only code behind #[cfg(unix)], "
            "pass encoding=\"utf-8\", newline=\"\\n\" in Python, and use fileURLToPath in Node."
        ),
    },
    "SPEC-VER-001": {
        "title": "Specification naming, SemVer floor, non-draft headers, and governance parity",
        "rationale": (
            "P-SPEC-VERSION requires flat docs/specs/<nom|strat>-<topic>-spec.md filenames, "
            "exact SemVer **Version:** X.Y.Z >= 0.10.0, non-draft **Status:** and title, "
            "and 1:1 registration in docs/spec-governance.md."
        ),
        "fix": (
            "Rename the spec to docs/specs/<nom|strat>-<topic>-spec.md, set exact "
            "**Version:** X.Y.Z (>= 0.10.0) and non-draft **Status:**, and update "
            "docs/spec-governance.md."
        ),
    },
    "STORAGE-PATH-001": {
        "title": "Centralized StorageLayout authority and banned direct/legacy storage paths",
        "rationale": (
            "All storage access must flow through StorageLayout, Config API, Thumbnail API, "
            "and Cache API. Production Rust modules outside the explicit StorageLayout and "
            "protocol/watcher allowlist must not construct raw '.stratomicon' path joins or "
            "legacy 'caches/thumbnails' and 'workspace_state.json' paths."
        ),
        "fix": (
            "Route storage path construction through stratomicon-core::storage::layout "
            "(StorageRoots / StorageLayout) and the public Config, Thumbnail, or Cache APIs."
        ),
    },
}

_PATH_LINE_RE = re.compile(r"^([^\s:]+):(\d+):\s*(.*)$")
_PATH_ONLY_RE = re.compile(r"^([^\s:]+):\s*(.*)$")
_CODE_PREFIX_RE = re.compile(r"^\[([A-Z0-9-]+)\]\s*(.*)$")


def _infer_rule_code(raw_error: str, path: str | None) -> str:
    """Infers a canonical rule code for diagnostic strings lacking an explicit [CODE] prefix."""
    if "STORAGE-PATH-" in raw_error:
        return "STORAGE-PATH-001"
    if "CROSS-OS-" in raw_error:
        return "CROSS-OS-001"
    if "P-SPEC-VERSION" in raw_error:
        return "SPEC-VER-001"
    if "P-LICENSE-HEADER" in raw_error:
        return "HYGIENE-SPDX"
    if "CRLF" in raw_error or "trailing EOF newline" in raw_error or "trailing whitespace" in raw_error:
        return "HYGIENE-EOL"
    if "Rust module circular import" in raw_error:
        return "RUST-CYCLE-001"
    if "JS ES-module circular import" in raw_error:
        return "JS-CYCLE-001"
    if raw_error.startswith("api-contract:") or path == "docs/contracts/api-overview.md":
        return "API-CONTRACT-001"
    if "plugin-api" in raw_error or path in {
        "docs/contracts/plugin-api-overview.md",
        "sdk/types/stratomicon-plugin-sdk.d.ts",
    }:
        return "PLUGIN-CONTRACT-001"
    if "SVG" in raw_error or (path is not None and path.endswith(".svg")):
        return "SVG-MATRIX-001"
    if "Version Matrix" in raw_error:
        return "VER-MATRIX-001"
    return "RULE-001"


def parse_error_record(raw_error: str) -> dict[str, object]:
    """Parses a human-readable rule error string into a structured JSON diagnostic record."""
    path: str | None = None
    line: int | None = None
    body = raw_error

    path_line_match = _PATH_LINE_RE.match(raw_error)
    if path_line_match is not None:
        path = path_line_match.group(1)
        line = int(path_line_match.group(2))
        body = path_line_match.group(3)
    else:
        path_match = _PATH_ONLY_RE.match(raw_error)
        if path_match is not None and not raw_error.startswith(
            ("Rust module circular", "JS ES-module circular")
        ):
            candidate = path_match.group(1)
            if "/" in candidate or "." in candidate or candidate in {"Cargo.toml", "README.md", "AGENTS.md"}:
                path = candidate
                body = path_match.group(2)

    code_match = _CODE_PREFIX_RE.match(body)
    if code_match is not None:
        code = code_match.group(1)
        body = code_match.group(2)
    else:
        code = _infer_rule_code(raw_error, path)

    fix = ""
    if ". Fix: " in body:
        message, fix = body.split(". Fix: ", 1)
    elif " Fix: " in body:
        message, fix = body.split(" Fix: ", 1)
    else:
        message = body

    if not fix:
        info = RULE_EXPLANATIONS.get(code)
        if info is not None:
            fix = info["fix"]

    return {
        "code": code,
        "path": path,
        "line": line,
        "message": message.strip(),
        "fix": fix.strip(),
    }


def build_json_report(
    passed: bool,
    scanned_files: int,
    errors: list[str],
    advisories: list[str],
    mode: str | None = None,
) -> dict[str, object]:
    """Builds the machine-readable JSON output payload for check-rules.py --json."""
    payload: dict[str, object] = {
        "passed": passed,
        "scannedFiles": scanned_files,
        "errors": [parse_error_record(item) for item in errors],
        "advisories": list(advisories),
    }
    if mode is not None:
        payload["mode"] = mode
    return payload


def format_rule_explanation(code: str, as_json: bool = False) -> tuple[str, int]:
    """Formats the --explain output for a rule code and returns `(output, exit_code)`."""
    normalized = code.strip().upper()
    entry = RULE_EXPLANATIONS.get(normalized)
    if entry is None:
        available = sorted(RULE_EXPLANATIONS.keys())
        if as_json:
            return (
                json.dumps(
                    {
                        "error": f"Unknown rule code: {code}",
                        "availableCodes": available,
                    },
                    indent=2,
                ),
                2,
            )
        return (
            f"Unknown rule code '{code}'. Available codes: {', '.join(available)}",
            2,
        )
    if as_json:
        return (
            json.dumps(
                {
                    "code": normalized,
                    "title": entry["title"],
                    "rationale": entry["rationale"],
                    "fix": entry["fix"],
                },
                indent=2,
            ),
            0,
        )
    text = (
        f"{normalized}: {entry['title']}\n"
        f"Rationale: {entry['rationale']}\n"
        f"Fix: {entry['fix']}"
    )
    return text, 0
