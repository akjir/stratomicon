#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Deterministic generator and verifier for docs/contracts/api-overview.md.

Reads the authoritative machine-readable contract at docs/contracts/api-contract.json
and either writes (--write) or verifies (--check) the derived Markdown command overview.
"""

from __future__ import annotations

import argparse
import json
import pathlib
import sys

sys.dont_write_bytecode = True


def configure_utf8_stdio() -> None:
    """Configures UTF-8 stdout/stderr encoding with replacement fallback on Windows/POSIX."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="replace")

ROOT = pathlib.Path(__file__).resolve().parent.parent
CONTRACT_PATH = ROOT / "docs" / "contracts" / "api-contract.json"
OVERVIEW_PATH = ROOT / "docs" / "contracts" / "api-overview.md"


def escape_markdown_cell(text: str) -> str:
    """Escapes pipe characters for GitHub Flavored Markdown table cells."""
    return text.replace("|", r"\|")


def render_api_overview(contract: dict[str, object]) -> str:
    """Renders the deterministic Markdown API overview from parsed api-contract.json data."""
    commands = contract["commands"]
    auxiliary = contract["auxiliaryEndpoints"]
    error_codes = contract["errorCodes"]
    assert isinstance(commands, list)
    assert isinstance(auxiliary, list)
    assert isinstance(error_codes, list)

    tauri_count = sum(1 for item in commands if item["transports"]["tauri"]["enabled"])
    http_count = sum(1 for item in commands if item["transports"]["http"]["enabled"])
    mcp_count = sum(1 for item in commands if item["transports"]["mcp"]["enabled"])
    occ_required = sum(1 for item in commands if item["occPolicy"] == "required")
    occ_optional = sum(1 for item in commands if item["occPolicy"] == "optional")

    lines: list[str] = [
        "# Stratomicon API Command Overview",
        "",
        "**Category:** Internal Architecture (Generated) ([Specification Governance](../spec-governance.md))",
        "",
        "> [!NOTE]",
        "> Generated deterministically from [`docs/contracts/api-contract.json`](api-contract.json). Do not edit manually. Regenerate with `python3 scripts/sync-api-overview.py --write`.",
        "",
        "## 1. Contract Summary",
        "",
        "| Metric | Value |",
        "| :--- | :--- |",
        f"| Schema version | `{contract['schemaVersion']}` |",
        f"| Contract version | `{contract['contractVersion']}` |",
        f"| MCP protocol version | `{contract['mcpProtocolVersion']}` |",
        f"| Total public RPC commands | `{len(commands)}` |",
        f"| Tauri IPC commands (`tauri.enabled`) | `{tauri_count}` |",
        f"| HTTP RPC commands (`http.enabled`) | `{http_count}` |",
        f"| MCP tools (`mcp.enabled`, strict opt-in) | `{mcp_count}` |",
        f"| Auxiliary HTTP/streaming endpoints | `{len(auxiliary)}` |",
        f"| OCC preconditions (`required` / `optional`) | `{occ_required}` / `{occ_optional}` |",
        f"| Registered wire error codes | `{len(error_codes)}` |",
        "",
        "## 2. Auxiliary Endpoints",
        "",
        "| ID | HTTP Route | Tauri Binding | Frontend Method | Description |",
        "| :--- | :--- | :--- | :--- | :--- |",
    ]

    for endpoint in auxiliary:
        http_route = f"`{endpoint['httpMethod']} {endpoint['httpPath']}`"
        tauri_binding = f"`{endpoint['tauriBinding']}`" if endpoint.get("tauriBinding") else "none"
        frontend_method = (
            f"`{endpoint['frontendMethod']}`" if endpoint.get("frontendMethod") else "none"
        )
        description = escape_markdown_cell(str(endpoint["description"]))
        lines.append(
            f"| `{endpoint['id']}` | {http_route} | {tauri_binding} | {frontend_method} | {description} |"
        )

    lines.extend(
        [
            "",
            "## 3. Public Command Matrix",
            "",
            "| Command | Category | Mode | OCC | Tauri | HTTP | MCP | Frontend | Response DTO | Boundary |",
            "| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
        ]
    )

    for item in commands:
        mode = "write" if item["mutating"] else "read"
        occ = item["occPolicy"]
        tauri_info = item["transports"]["tauri"]
        http_info = item["transports"]["http"]
        mcp_info = item["transports"]["mcp"]
        tauri_cell = f"`{tauri_info['command']}`" if tauri_info["enabled"] else "off"
        http_cell = (
            f"`{http_info['method']} {http_info['path']}`" if http_info["enabled"] else "off"
        )
        mcp_cell = f"`{mcp_info['toolName']}`" if mcp_info["enabled"] else "off"
        frontend_cell = f"`{item['frontend']['method']}`"
        response_cell = f"`{escape_markdown_cell(str(item['responseType']))}`"
        boundary_cell = f"`{item['securityBoundary']}`"
        lines.append(
            f"| `{item['id']}` | `{item['category']}` | `{mode}` | `{occ}` | "
            f"{tauri_cell} | {http_cell} | {mcp_cell} | {frontend_cell} | "
            f"{response_cell} | {boundary_cell} |"
        )

    return "\n".join(lines) + "\n"


def load_contract(contract_path: pathlib.Path = CONTRACT_PATH) -> dict[str, object]:
    """Loads and parses docs/contracts/api-contract.json."""
    parsed = json.loads(contract_path.read_text(encoding="utf-8"))
    if not isinstance(parsed, dict):
        raise ValueError("api-contract.json top-level value must be a JSON object")
    return parsed


def main() -> int:
    """Runs the API overview generator or drift verification check."""
    configure_utf8_stdio()
    parser = argparse.ArgumentParser(
        description="Generate or verify docs/contracts/api-overview.md from api-contract.json."
    )
    mode_group = parser.add_mutually_exclusive_group(required=True)
    mode_group.add_argument(
        "--check",
        action="store_true",
        help="Verify docs/contracts/api-overview.md matches api-contract.json without writing.",
    )
    mode_group.add_argument(
        "--write",
        action="store_true",
        help="Regenerate docs/contracts/api-overview.md from api-contract.json.",
    )
    args = parser.parse_args()

    contract = load_contract()
    expected = render_api_overview(contract)

    if args.write:
        OVERVIEW_PATH.parent.mkdir(parents=True, exist_ok=True)
        OVERVIEW_PATH.write_text(expected, encoding="utf-8", newline="\n")
        print(f"Updated {OVERVIEW_PATH.relative_to(ROOT).as_posix()}.")
        return 0

    if not OVERVIEW_PATH.is_file():
        print(
            "docs/contracts/api-overview.md is missing. Run: python3 scripts/sync-api-overview.py --write",
            file=sys.stderr,
        )
        return 1
    actual = OVERVIEW_PATH.read_text(encoding="utf-8")
    if actual != expected:
        print(
            "docs/contracts/api-overview.md is out of date with docs/contracts/api-contract.json. "
            "Run: python3 scripts/sync-api-overview.py --write",
            file=sys.stderr,
        )
        return 1

    print("API overview matches docs/contracts/api-contract.json.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
