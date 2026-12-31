# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Diff-scoped security, performance, resource disposal, and OOM test pre-scan (--audit-diff)."""

from __future__ import annotations

from collections import defaultdict
import json
import pathlib
import re
import sys

sys.dont_write_bytecode = True

from _lib import run_git
from .js_rules import strip_js_comments_and_strings
from .rust_scanner import split_rust_production_lines
from .workspace import is_plugin_vendor_path, load_text

DIFF_HUNK_HEADER_RE = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@")
AUDIT_RUST_UNBOUNDED_READ_RE = re.compile(r"\.read_to_(?:end|string)\s*\(")
AUDIT_RUST_SHELL_SPAWN_RE = re.compile(
    r'\bCommand::new\(\s*"(?:sh|bash|cmd|cmd\.exe|powershell|pwsh)"\s*\)'
)
AUDIT_RUST_PROD_PANIC_RE = re.compile(
    r"(?:\.(?:unwrap|expect)\s*\(|\b(?:panic|todo|unimplemented)!\s*\()"
)
AUDIT_RUST_RACE_PATH_PROBE_RE = re.compile(r"([A-Za-z_][A-Za-z0-9_]*)\.(?:is_file|is_dir)\s*\(\s*\)")
AUDIT_RUST_SAFE_FILETYPE_RECEIVERS = frozenset(
    {"file_type", "filetype", "ft", "metadata", "meta", "entry_meta", "entry_type"}
)
AUDIT_RUST_RAW_CANONICALIZE_RE = re.compile(r"\bfs::canonicalize\s*\(")
AUDIT_RUST_REMOVE_ZERO_RE = re.compile(r"\.remove\(\s*0\s*\)")
AUDIT_RUST_CHAINED_REPLACE_RE = re.compile(r"\.replace\([^)]*\)\s*\.replace\(")
AUDIT_RUST_LOOP_HEADER_RE = re.compile(r"^\s*(?:(?:'[a-z_][a-z0-9_]*:\s*)?(?:for|while|loop)\b)")
AUDIT_RUST_LOOP_ALLOC_RE = re.compile(r"\bformat!\s*\(")
AUDIT_JS_WILDCARD_POSTMESSAGE_RE = re.compile(r"\.postMessage\s*\([^)]*,\s*['\"]\*['\"]\s*\)")
AUDIT_JS_FOR_IN_RE = re.compile(r"\bfor\s*\(\s*(?:const|let|var)\s+\w+\s+in\b")
AUDIT_JS_MATH_RANDOM_RE = re.compile(r"\bMath\.random\s*\(")
AUDIT_JS_LOOP_HEADER_RE = re.compile(r"^\s*(?:for|while)\s*\(")
AUDIT_JS_LAYOUT_READ_RE = re.compile(
    r"(?:\.getBoundingClientRect\s*\(|\.(?:offsetWidth|offsetHeight|clientWidth|clientHeight|scrollTop|scrollLeft)\b|\bgetComputedStyle\s*\()"
)
AUDIT_JS_LINEAR_SCAN_RE = re.compile(r"\.(?:includes|find|findIndex)\s*\(")
AUDIT_JS_UNSAFE_DOM_ASSERT_RE = re.compile(
    r"\bassert\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\s*\(\s*"
    r"(?![^,]*(?:\.(?:textContent|className|tagName|id|value|length|hidden|disabled|checked|innerText|nodeName)\b"
    r"|\.(?:getAttribute|hasAttribute|matches|contains)\s*\("
    r"|\.dataset\b|===|!==|isEditableTarget\s*\())"
    r"[^,]*(?:querySelector\s*\(|getElementById\s*\(|\bactiveElement\b|\bparentNode\b|\bfirstChild\b|\bchildren\[)"
)
AUDIT_JS_DISPOSAL_PAIRS = (
    (re.compile(r"\bsetInterval\s*\("), "clearInterval", "setInterval without clearInterval in file"),
    (re.compile(r"\bnew\s+ResizeObserver\s*\("), "disconnect", "ResizeObserver without disconnect() in file"),
    (re.compile(r"\bnew\s+MutationObserver\s*\("), "disconnect", "MutationObserver without disconnect() in file"),
    (re.compile(r"\bnew\s+IntersectionObserver\s*\("), "disconnect", "IntersectionObserver without disconnect() in file"),
    (re.compile(r"\bURL\.createObjectURL\s*\("), "revokeObjectURL", "URL.createObjectURL without revokeObjectURL() in file"),
)


def _collect_diff_added_lines(
    root: pathlib.Path,
    diff_range: str,
) -> dict[str, list[tuple[int, str]]]:
    """Parses added/modified lines with 1-based line numbers from `git diff -U0 <diff_range>`."""
    proc = run_git(root, "diff", "--no-ext-diff", "--no-color", "-U0", diff_range)
    if proc.returncode != 0:
        raise RuntimeError(f"git diff {diff_range} failed: {proc.stderr.strip()}")

    added: dict[str, list[tuple[int, str]]] = defaultdict(list)
    current_rel: str | None = None
    current_line = 0
    for raw_line in proc.stdout.splitlines():
        if raw_line.startswith("+++ b/"):
            current_rel = raw_line[6:].strip().replace("\\", "/")
            continue
        if raw_line.startswith("+++ "):
            current_rel = None
            continue
        hunk = DIFF_HUNK_HEADER_RE.match(raw_line)
        if hunk is not None:
            current_line = int(hunk.group(1))
            continue
        if current_rel is None:
            continue
        if raw_line.startswith("+") and not raw_line.startswith("+++"):
            added[current_rel].append((current_line, raw_line[1:]))
            current_line += 1
        elif raw_line.startswith(" "):
            current_line += 1

    # Also include untracked workspace files when auditing uncommitted changes against HEAD.
    if diff_range == "HEAD":
        status_proc = run_git(root, "ls-files", "--others", "--exclude-standard")
        if status_proc.returncode == 0:
            for rel_line in status_proc.stdout.splitlines():
                rel = rel_line.strip().replace("\\", "/")
                target = root / rel
                if not rel or not target.is_file():
                    continue
                if target.suffix not in {".rs", ".js", ".mjs", ".py", ".sh"}:
                    continue
                for line_no, content in enumerate(
                    load_text(target, errors_mode="replace").splitlines(), 1
                ):
                    added[rel].append((line_no, content))
    return added


def _compute_line_in_loop_flags(lines: list[str], loop_header_re: re.Pattern[str]) -> list[bool]:
    """Marks 0-based line indices that lie inside a brace-delimited `for`/`while`/`loop` block."""
    in_loop: list[bool] = [False] * len(lines)
    brace_depth = 0
    loop_depths: list[int] = []
    pending_loop = False
    for idx, line in enumerate(lines):
        stripped = line.lstrip()
        if stripped.startswith(("//", "*", "/*")):
            in_loop[idx] = bool(loop_depths)
            continue
        if loop_header_re.search(line):
            pending_loop = True
        opens = line.count("{")
        closes = line.count("}")
        if pending_loop and opens > 0:
            loop_depths.append(brace_depth + 1)
            pending_loop = False
        in_loop[idx] = bool(loop_depths)
        brace_depth = max(0, brace_depth + opens - closes)
        while loop_depths and brace_depth < loop_depths[-1]:
            loop_depths.pop()
    return in_loop


def audit_diff_lines(
    root: pathlib.Path,
    added_by_file: dict[str, list[tuple[int, str]]],
) -> list[str]:
    """Scans added diff lines for high-signal security, performance, disposal, and OOM test cues."""
    findings: list[str] = []

    for rel, entries in sorted(added_by_file.items()):
        file_path = root / rel
        if not file_path.is_file() or is_plugin_vendor_path(rel):
            continue
        suffix = file_path.suffix
        if suffix not in {".rs", ".js", ".mjs"}:
            continue

        full_text = load_text(file_path, errors_mode="replace")
        full_lines = full_text.splitlines()

        if suffix == ".rs":
            is_test_file = "/tests/" in f"/{rel}" or rel.endswith(("_tests.rs", "/tests.rs"))
            if is_test_file:
                continue
            prod_line_count = len(split_rust_production_lines(full_text))
            in_loop = _compute_line_in_loop_flags(full_lines, AUDIT_RUST_LOOP_HEADER_RE)
            allow_raw_canon = rel.endswith(("/fs_util.rs", "/safe_fs.rs"))
            for line_no, raw_line in entries:
                if line_no > prod_line_count:
                    continue
                stripped = raw_line.lstrip()
                if not stripped or stripped.startswith("//"):
                    continue
                if AUDIT_RUST_UNBOUNDED_READ_RE.search(raw_line) and ".take(" not in raw_line:
                    window = "\n".join(full_lines[max(0, line_no - 4) : line_no])
                    if ".take(" not in window:
                        findings.append(
                            f"[Security] {rel}:{line_no} | P-BOUND-ALLOC | unbounded read_to_end/read_to_string without .take(MAX_*)"
                        )
                if AUDIT_RUST_SHELL_SPAWN_RE.search(raw_line):
                    findings.append(
                        f"[Security] {rel}:{line_no} | P-TRANSPORT-SECURITY | shell Command invocation (use direct argv list)"
                    )
                if AUDIT_RUST_PROD_PANIC_RE.search(raw_line):
                    item_window = "\n".join(full_lines[max(0, line_no - 8) : line_no])
                    if "#[cfg(test)]" not in item_window and "#[cfg(all(test," not in item_window:
                        findings.append(
                            f"[Stability] {rel}:{line_no} | P-NULL-SAFE | unwrap/expect/panic macro in production Rust code"
                        )
                for race_match in AUDIT_RUST_RACE_PATH_PROBE_RE.finditer(raw_line):
                    if race_match.group(1) not in AUDIT_RUST_SAFE_FILETYPE_RECEIVERS:
                        findings.append(
                            f"[Security] {rel}:{line_no} | P-ATOMIC-STATE | Path::is_file/is_dir probe (verify non-race-exposed path vs symlink_metadata retry)"
                        )
                        break
                if not allow_raw_canon and AUDIT_RUST_RAW_CANONICALIZE_RE.search(raw_line):
                    findings.append(
                        f"[Security] {rel}:{line_no} | P-TRANSPORT-SECURITY | raw fs::canonicalize outside centralized containment helper"
                    )
                if AUDIT_RUST_REMOVE_ZERO_RE.search(raw_line):
                    findings.append(
                        f"[Speed] {rel}:{line_no} | P-NO-QUADRATIC | Vec::remove(0) shifts O(N) elements (prefer VecDeque or swap_remove)"
                    )
                if AUDIT_RUST_CHAINED_REPLACE_RE.search(raw_line):
                    findings.append(
                        f"[Speed] {rel}:{line_no} | P-UNIFIED-PARSER | chained .replace() scans and allocates multiple passes"
                    )
                if 1 <= line_no <= len(in_loop) and in_loop[line_no - 1] and AUDIT_RUST_LOOP_ALLOC_RE.search(raw_line):
                    findings.append(
                        f"[Speed] {rel}:{line_no} | P-ZERO-ALLOC | format! allocation inside loop (verify cold path or reuse scratch buffer)"
                    )
            continue

        if rel.startswith("tests/frontend/") and rel.endswith(".test.mjs"):
            for line_no, raw_line in entries:
                stripped = raw_line.lstrip()
                if not stripped or stripped.startswith(("//", "*", "/*")):
                    continue
                if AUDIT_JS_UNSAFE_DOM_ASSERT_RE.search(raw_line):
                    findings.append(
                        f"[Stability] {rel}:{line_no} | OOM-GUARDRAIL | potential raw DOM node passed to assert.equal/deepEqual (project to primitives)"
                    )
            continue

        if not rel.startswith(("frontend/", "plugins/core/")):
            continue

        in_loop = _compute_line_in_loop_flags(full_lines, AUDIT_JS_LOOP_HEADER_RE)
        reported_disposals: set[str] = set()
        for line_no, raw_line in entries:
            stripped = raw_line.lstrip()
            if not stripped or stripped.startswith(("//", "*", "/*")):
                continue
            code = strip_js_comments_and_strings(raw_line)
            if AUDIT_JS_WILDCARD_POSTMESSAGE_RE.search(raw_line):
                findings.append(
                    f"[Security] {rel}:{line_no} | P-TRANSPORT-SECURITY | postMessage with '*' targetOrigin (verify non-secret handshake or pin origin)"
                )
            if AUDIT_JS_FOR_IN_RE.search(code):
                findings.append(
                    f"[Security] {rel}:{line_no} | P-PROTO-SAFE | for..in iteration (prefer Object.keys/Object.entries or Object.hasOwn)"
                )
            if AUDIT_JS_MATH_RANDOM_RE.search(code):
                findings.append(
                    f"[Security] {rel}:{line_no} | P-SECRET-HYGIENE | Math.random() call (use crypto.getRandomValues/randomUUID for tokens/IDs)"
                )
            if 1 <= line_no <= len(in_loop) and in_loop[line_no - 1]:
                if AUDIT_JS_LAYOUT_READ_RE.search(code):
                    findings.append(
                        f"[Speed] {rel}:{line_no} | P-BATCH-DOM | layout read inside loop (batch reads before DOM/style writes)"
                    )
                if AUDIT_JS_LINEAR_SCAN_RE.search(code):
                    findings.append(
                        f"[Speed] {rel}:{line_no} | P-NO-QUADRATIC | Array.includes/find inside loop (prefer Set/Map lookup if unbounded)"
                    )
            for pattern, teardown_token, message in AUDIT_JS_DISPOSAL_PAIRS:
                if teardown_token not in reported_disposals and pattern.search(code):
                    if teardown_token not in full_text:
                        reported_disposals.add(teardown_token)
                        findings.append(
                            f"[Stability] {rel}:{line_no} | P-DISPOSE-RESOURCES | {message}"
                        )

    return findings


def run_audit_diff_command(
    root: pathlib.Path,
    diff_range: str,
    fail_on_audit: bool,
    as_json: bool = False,
) -> int:
    """Runs the zero-token diff-scoped security and performance pre-scan."""
    try:
        added_by_file = _collect_diff_added_lines(root, diff_range)
    except RuntimeError as error:
        if as_json:
            print(json.dumps({"passed": False, "error": str(error), "findings": []}, indent=2))
        else:
            print(f"Audit diff error: {error}", file=sys.stderr)
        return 2
    findings = audit_diff_lines(root, added_by_file)
    total_lines = sum(len(items) for items in added_by_file.values())
    if as_json:
        print(
            json.dumps(
                {
                    "passed": not findings or not fail_on_audit,
                    "diffRange": diff_range,
                    "scannedFiles": len(added_by_file),
                    "scannedLines": total_lines,
                    "findings": findings,
                },
                indent=2,
            )
        )
        return 1 if (findings and fail_on_audit) else 0
    if not findings:
        print(
            f"Audit diff clean ({len(added_by_file)} file(s), {total_lines} added line(s) scanned for {diff_range})."
        )
        return 0
    print(
        f"Audit diff reported {len(findings)} cue(s) across {len(added_by_file)} file(s) ({diff_range}):"
    )
    for item in findings:
        print(f"  {item}")
    return 1 if fail_on_audit else 0
