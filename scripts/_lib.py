# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Shared stdlib-only helpers for Stratomicon automation and verification scripts."""

from __future__ import annotations

import os
import pathlib
import re
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True

SEMVER_EXACT_RE = re.compile(r"^\d+\.\d+\.\d+$")

_JS_COMMENT_OR_STRING_RE = re.compile(
    r"""'[^'\\]*(?:\\[\s\S][^'\\]*)*'?|"[^"\\]*(?:\\[\s\S][^"\\]*)*"?|`[^`\\]*(?:\\[\s\S][^`\\]*)*`?|//[^\n]*|/\*[\s\S]*?(?:\*/|$)"""
)
_JS_IDENT_OR_DOT_CHARS = frozenset(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_$."
)
_JS_IMPORT_SPEC_RE = re.compile(
    r"""import(?:\s*\(\s*['"](\.[^'"]+)['"]\s*\)|\s+(?:[^'";=]*?\s+from\s+)?['"](\.[^'"]+)['"])"""
)
_JS_EXPORT_SPEC_RE = re.compile(
    r"""export\s+(?!(?:const|let|var|function|async|class|default)\b)(?:[^'";=]*?\s+from\s+)?['"](\.[^'"]+)['"]"""
)


def configure_utf8_stdio() -> None:
    """Reconfigures stdout and stderr to UTF-8 with replacement on non-UTF-8 terminals."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="replace")


def run_git(
    root: pathlib.Path,
    *args: str,
    timeout: int = 30,
) -> subprocess.CompletedProcess[str]:
    """Executes git inside `root` with canonical UTF-8 output and disabled path/diff prefix mangling."""
    return subprocess.run(
        [
            "git",
            "-c",
            "core.quotepath=false",
            "-c",
            "diff.mnemonicPrefix=false",
            "-c",
            "diff.noprefix=false",
            *args,
        ],
        cwd=str(root),
        text=True,
        encoding="utf-8",
        capture_output=True,
        timeout=timeout,
        check=False,
    )


def strip_js_comments(text: str) -> str:
    """Blanks JS `//` and `/* ... */` comments outside string literals while preserving newlines."""
    if "//" not in text and "/*" not in text:
        return text

    def replace_token(match: re.Match[str]) -> str:
        token = match.group(0)
        if token.startswith("//"):
            return ""
        if token.startswith("/*"):
            return "\n" * token.count("\n")
        return token

    return _JS_COMMENT_OR_STRING_RE.sub(replace_token, text)


def extract_js_import_specifiers(code_text: str) -> list[str]:
    """Extracts relative static and dynamic ES-module import specifiers from comment-free JS."""
    has_import = "import" in code_text
    has_export = "export" in code_text
    if not has_import and not has_export:
        return []
    specifiers: list[str] = []
    boundary_chars = _JS_IDENT_OR_DOT_CHARS
    if has_import:
        for match in _JS_IMPORT_SPEC_RE.finditer(code_text):
            start = match.start()
            if start == 0 or code_text[start - 1] not in boundary_chars:
                spec = match.group(1) or match.group(2)
                if spec:
                    specifiers.append(spec)
    if has_export and "from" in code_text:
        for match in _JS_EXPORT_SPEC_RE.finditer(code_text):
            start = match.start()
            if start == 0 or code_text[start - 1] not in boundary_chars:
                specifiers.append(match.group(1))
    return specifiers


def count_nom_braces(line: str) -> tuple[int, int]:
    """Counts unquoted `{` and `}` characters on a `.nom` line, ignoring `//` comments and strings."""
    if "{" not in line and "}" not in line:
        return 0, 0
    open_count = 0
    close_count = 0
    in_string = False
    escaped = False
    index = 0
    length = len(line)
    while index < length:
        character = line[index]
        if escaped:
            escaped = False
            index += 1
            continue
        if in_string:
            if character == "\\":
                escaped = True
            elif character == '"':
                in_string = False
            index += 1
            continue
        if character == '"':
            in_string = True
        elif character == "/" and index + 1 < length and line[index + 1] == "/":
            break
        elif character == "{":
            open_count += 1
        elif character == "}":
            close_count += 1
        index += 1
    return open_count, close_count


def parse_semver_tuple(version: str) -> tuple[int, int, int] | None:
    """Parses canonical SemVer 2.0.0 X.Y.Z (no leading zeros) into an int tuple."""
    if not SEMVER_EXACT_RE.match(version):
        return None
    parts = version.split(".")
    if any(len(part) > 1 and part.startswith("0") for part in parts):
        return None
    return int(parts[0]), int(parts[1]), int(parts[2])


def atomic_write_text(
    path: pathlib.Path,
    content: str,
    encoding: str = "utf-8",
    newline: str = "\n",
) -> None:
    """Atomically writes UTF-8 LF text to `path` via a sibling temporary file and os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: pathlib.Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding=encoding,
            newline=newline,
            dir=str(path.parent),
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as handle:
            tmp_path = pathlib.Path(handle.name)
            handle.write(content)
            handle.flush()
        os.replace(tmp_path, path)
        tmp_path = None
    finally:
        if tmp_path is not None and tmp_path.exists():
            tmp_path.unlink()
