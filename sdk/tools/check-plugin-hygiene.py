#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Standalone portable hygiene and security checker for external Stratomicon plugins.

Bundled inside the versioned Stratomicon Plugin Dev SDK (`tools/check-plugin-hygiene.py`)
so external plugin repositories can validate hygiene, safe DOM usage, CSS token discipline,
test-assertion safety, and manifest spec parity without duplicating repository scripts.
"""

from __future__ import annotations

import argparse
import pathlib
import re
import sys

EXPECTED_PLUGIN_SPEC = "0.5.0"
TEXT_SUFFIXES = frozenset({".css", ".d.ts", ".html", ".js", ".json", ".md", ".mjs", ".nom", ".py", ".sh", ".yml", ".yaml"})
SKIP_DIRS = frozenset({".git", ".stratomicon", "build", "dist", "node_modules", "target", "vendor"})

FORBIDDEN_JS_SINKS = (
    (re.compile(r"\.(?:innerHTML|outerHTML)\s*="), "forbidden HTML sink (innerHTML/outerHTML)"),
    (re.compile(r"\.insertAdjacentHTML\s*\("), "forbidden HTML sink (insertAdjacentHTML)"),
    (re.compile(r"\bdocument\.write\s*\("), "forbidden HTML sink (document.write)"),
    (re.compile(r"\.srcdoc\s*="), "forbidden iframe srcdoc assignment"),
    (re.compile(r"\beval\s*\("), "forbidden dynamic eval()"),
    (re.compile(r"\bnew\s+Function\s*\("), "forbidden dynamic Function constructor"),
    (re.compile(r"^\s*export\s+\*\s+from\b", re.MULTILINE), "forbidden wildcard barrel export (* from)"),
)
RAW_HEX_COLOR_RE = re.compile(r"(?<![A-Za-z0-9_-])#[0-9a-fA-F]{3,8}\b")
UNSAFE_DOM_ASSERT_RE = re.compile(
    r"\bassert\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\s*\(\s*"
    r"(?![^,]*(?:\.(?:textContent|className|tagName|id|value|length|hidden|disabled|checked|innerText|nodeName)\b"
    r"|\.(?:getAttribute|hasAttribute|matches|contains)\s*\("
    r"|\.dataset\b|===|!==))"
    r"[^,]*(?:querySelector\s*\(|getElementById\s*\(|\bactiveElement\b|\bparentNode\b|\bfirstChild\b|\bchildren\[)"
)
PLUGIN_SPEC_LINE_RE = re.compile(r"^\s*plugin_spec\s+(\S+)\s*$", re.MULTILINE)
_REGEX_PRECEDING_KEYWORDS = frozenset(
    {
        "await",
        "case",
        "delete",
        "do",
        "else",
        "in",
        "instanceof",
        "new",
        "of",
        "return",
        "throw",
        "typeof",
        "void",
        "yield",
    }
)


def _scan_js_template_segment(
    text: str,
    start: int,
    out: list[str],
    template_brace_depths: list[int],
) -> tuple[int, str]:
    """Scans a JS template literal chunk from `start` until closing backtick or `${` interpolation."""
    index = start
    length = len(text)
    while index < length:
        ch = text[index]
        if ch == "\\":
            if index + 1 < length:
                out.append(text[index : index + 2])
                index += 2
            else:
                out.append(ch)
                index += 1
            continue
        if ch == "`":
            out.append(ch)
            return index + 1, "value"
        if ch == "$" and index + 1 < length and text[index + 1] == "{":
            out.append("${")
            template_brace_depths.append(0)
            return index + 2, "op"
        out.append(ch)
        index += 1
    return index, "value"


def _strip_js_comments(text: str) -> str:
    """Single-pass JS comment stripper skipping strings, template literals, and regex literals."""
    if "//" not in text and "/*" not in text:
        return text
    out: list[str] = []
    template_brace_depths: list[int] = []
    prev_token = "op"
    index = 0
    length = len(text)

    while index < length:
        ch = text[index]
        nxt = text[index + 1] if index + 1 < length else ""

        if ch in ("'", '"'):
            quote = ch
            out.append(ch)
            index += 1
            while index < length:
                cur = text[index]
                if cur == "\\":
                    if index + 1 < length:
                        out.append(text[index : index + 2])
                        index += 2
                    else:
                        out.append(cur)
                        index += 1
                    continue
                out.append(cur)
                index += 1
                if cur == quote or cur == "\n":
                    break
            prev_token = "value"
            continue

        if ch == "`":
            out.append(ch)
            index, prev_token = _scan_js_template_segment(
                text, index + 1, out, template_brace_depths
            )
            continue

        if ch == "/" and nxt == "/":
            index += 2
            while index < length and text[index] != "\n":
                index += 1
            continue

        if ch == "/" and nxt == "*":
            index += 2
            newlines = 0
            while index < length:
                if text[index] == "*" and index + 1 < length and text[index + 1] == "/":
                    index += 2
                    break
                if text[index] == "\n":
                    newlines += 1
                index += 1
            out.append("\n" * newlines if newlines > 0 else " ")
            continue

        if ch == "/" and prev_token == "op":
            out.append(ch)
            index += 1
            in_char_class = False
            while index < length:
                cur = text[index]
                if cur == "\\":
                    if index + 1 < length:
                        out.append(text[index : index + 2])
                        index += 2
                    else:
                        out.append(cur)
                        index += 1
                    continue
                if cur == "[":
                    in_char_class = True
                elif cur == "]":
                    in_char_class = False
                out.append(cur)
                index += 1
                if (cur == "/" and not in_char_class) or cur == "\n":
                    break
            while index < length and text[index].isalpha():
                out.append(text[index])
                index += 1
            prev_token = "value"
            continue

        if ch == "{":
            if template_brace_depths:
                template_brace_depths[-1] += 1
            out.append(ch)
            prev_token = "op"
            index += 1
            continue

        if ch == "}":
            out.append(ch)
            index += 1
            if template_brace_depths:
                if template_brace_depths[-1] == 0:
                    template_brace_depths.pop()
                    index, prev_token = _scan_js_template_segment(
                        text, index, out, template_brace_depths
                    )
                else:
                    template_brace_depths[-1] -= 1
                    prev_token = "value"
            else:
                prev_token = "op"
            continue

        if ch.isalpha() or ch in ("_", "$"):
            start = index
            index += 1
            while index < length and (text[index].isalnum() or text[index] in ("_", "$")):
                index += 1
            word = text[start:index]
            out.append(word)
            prev_token = "op" if word in _REGEX_PRECEDING_KEYWORDS else "value"
            continue

        if ch.isdigit():
            out.append(ch)
            prev_token = "value"
            index += 1
            continue

        if ch.isspace():
            out.append(ch)
            index += 1
            continue

        if (ch == "+" and nxt == "+") or (ch == "-" and nxt == "-"):
            out.append(text[index : index + 2])
            prev_token = "value"
            index += 2
            continue

        out.append(ch)
        prev_token = "value" if ch in (")", "]") else "op"
        index += 1

    return "".join(out)


def _strip_css_comments(text: str) -> str:
    """Blanks CSS block comments while preserving line count."""
    return re.sub(r"/\*[\s\S]*?\*/", lambda m: "\n" * m.group(0).count("\n"), text)


def check_plugin_directory(plugin_root: pathlib.Path) -> list[str]:
    """Runs hygiene and security checks on an unpacked Stratomicon plugin directory."""
    errors: list[str] = []
    if not plugin_root.is_dir() or plugin_root.is_symlink():
        return [f"{plugin_root}: plugin root must be a real non-symlink directory"]

    manifest_path = plugin_root / "plugin.nom"
    if not manifest_path.is_file() or manifest_path.is_symlink():
        errors.append("plugin.nom: missing or symlinked manifest at plugin root")
    else:
        manifest_text = manifest_path.read_text(encoding="utf-8")
        first_non_empty = next(
            (line.strip() for line in manifest_text.splitlines() if line.strip() and not line.strip().startswith("#")),
            "",
        )
        if first_non_empty != "NOM 1.0.0":
            errors.append("plugin.nom: must start with 'NOM 1.0.0' header")
        spec_match = PLUGIN_SPEC_LINE_RE.search(manifest_text)
        if not spec_match or spec_match.group(1) != EXPECTED_PLUGIN_SPEC:
            found = spec_match.group(1) if spec_match else "<missing>"
            errors.append(
                f"plugin.nom: expected 'plugin_spec {EXPECTED_PLUGIN_SPEC}', found '{found}'"
            )

    for candidate in sorted(plugin_root.rglob("*")):
        rel_parts = candidate.relative_to(plugin_root).parts
        if any(part in SKIP_DIRS for part in rel_parts):
            continue
        rel = candidate.relative_to(plugin_root).as_posix()

        if candidate.is_symlink():
            errors.append(f"{rel}: symlinks are forbidden inside plugin repositories")
            continue
        if not candidate.is_file():
            continue
        suffix_lower = candidate.suffix.lower()
        name_lower = candidate.name.lower()
        if suffix_lower == ".nomp":
            errors.append(f"{rel}: packaged .nomp artifact must not be committed in plugin source")
            continue
        if name_lower in ("config.nom", "settings.nom") and not rel.lower().startswith("rulesets/"):
            errors.append(
                f"{rel}: local {candidate.name} outside rulesets/ must not be committed"
            )
            continue

        is_text = suffix_lower in TEXT_SUFFIXES or rel.lower().endswith(".d.ts")
        if not is_text:
            continue

        raw_bytes = candidate.read_bytes()
        if b"\r\n" in raw_bytes:
            errors.append(f"{rel}: CRLF line endings are forbidden (use LF)")
        try:
            text = raw_bytes.decode("utf-8")
        except UnicodeDecodeError as exc:
            errors.append(f"{rel}: invalid UTF-8 ({exc})")
            continue

        if text and not text.endswith("\n"):
            errors.append(f"{rel}: missing single trailing newline at EOF")
        if text.endswith("\n\n"):
            errors.append(f"{rel}: multiple blank lines at EOF")
        for line_no, line in enumerate(text.splitlines(), start=1):
            if line.endswith((" ", "\t")):
                errors.append(f"{rel}:{line_no}: trailing whitespace")
                break

        if rel.startswith("ui/") and suffix_lower in (".js", ".mjs"):
            stripped = _strip_js_comments(text)
            for pattern, message in FORBIDDEN_JS_SINKS:
                if pattern.search(stripped):
                    errors.append(f"{rel}: {message}")
        elif rel.startswith("ui/") and suffix_lower == ".css":
            stripped = _strip_css_comments(text)
            if RAW_HEX_COLOR_RE.search(stripped):
                errors.append(
                    f"{rel}: hardcoded hex color found (use STRAT-UI Tier 2 CSS custom properties var(--*))"
                )
        elif rel.startswith("tests/") and suffix_lower in (".js", ".mjs"):
            stripped = _strip_js_comments(text)
            if UNSAFE_DOM_ASSERT_RE.search(stripped):
                errors.append(
                    f"{rel}: unsafe node:assert/strict equality check on DOM node (project to primitive first)"
                )

    return errors


def main() -> int:
    """CLI entry point for standalone plugin hygiene validation."""
    parser = argparse.ArgumentParser(
        description="Validate external Stratomicon plugin hygiene, CSS token rules, and safe DOM/test usage."
    )
    parser.add_argument(
        "plugin_dir",
        nargs="?",
        default=".",
        help="Path to the unpacked external plugin directory (default: current directory).",
    )
    args = parser.parse_args()
    errors = check_plugin_directory(pathlib.Path(args.plugin_dir).resolve())
    if errors:
        for err in errors:
            print(f"[hygiene] {err}", file=sys.stderr)
        return 1
    print(f"Plugin hygiene check passed ({pathlib.Path(args.plugin_dir).resolve()}).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
