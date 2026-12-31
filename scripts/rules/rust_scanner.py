# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Pure Rust lexical masking, top-level item parsing, cfg evaluation, and offset lookup helpers."""

from __future__ import annotations

import bisect
import pathlib
import re
import sys

sys.dont_write_bytecode = True

NON_NEWLINE_RUN_RE = re.compile(r"[^\n]+")
RUST_BLOCK_COMMENT_EDGE_RE = re.compile(r"/\*|\*/")
_ASCII_IDENT_CHARS = frozenset(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_"
)
RUST_FAST_TOKEN_RE = re.compile(
    r'//[^\n]*'
    r'|/\*'
    r'|"'
    r"|'\\[^\n]?[^']*'?|'[^'\n]'"
)
RUST_NORMAL_STRING_RE = re.compile(r'"[^"\\]*(?:\\[\s\S][^"\\]*)*"?')
NON_WS_RE = re.compile(r"\S")
RUST_DELIM_RE = re.compile(r"[{}()\[\];]")

RUST_CFG_TEST_BLOCK_RE = re.compile(r"(?m)^#\[cfg\((?:test|all\(test\b)")
RUST_TRAILING_TEST_MOD_RE = re.compile(
    r"(?m)^#\[cfg\((?:test|all\(test\b)[^\n]*\]\s*\n\s*mod\s+tests\b"
)
RUST_PRIVATE_FREE_FN_RE = re.compile(
    r"^(?:pub\((?:crate|super|in\s+[^)]+)\)\s+)?(?:(?:async|const|unsafe)\s+)*fn\s+([A-Za-z_][A-Za-z0-9_]*)\b"
)
RUST_SCOPED_HELPER_ITEM_RE = re.compile(
    r"^(?:pub\((?:crate|super|in\s+[^)]+)\)\s+)?(?:const|static|struct|enum|type|trait)\s+([A-Za-z_][A-Za-z0-9_]*)\b"
)
RUST_IMPL_TARGET_RE = re.compile(
    r"^(?:unsafe\s+)?impl(?:<[^>]*>)?\s+(?:[A-Za-z_][A-Za-z0-9_:<>]*\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)\b"
)
RUST_INLINE_MOD_RE = re.compile(
    r"^(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{"
)
RUST_EXTERNAL_MOD_RE = re.compile(
    r"^(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;"
)
RUST_PATH_ATTR_RE = re.compile(r'^#\[\s*path\s*=\s*"([^"]+)"\s*\]$')
RUST_SEMICOLON_ITEM_RE = re.compile(
    r"^(?:pub(?:\([^)]*\))?\s+)?(?:use|type|static|extern\s+crate)\b"
)
RUST_CONST_VALUE_ITEM_RE = re.compile(
    r"^(?:pub(?:\([^)]*\))?\s+)?const\s+(?!fn\b|unsafe\s+fn\b)[A-Za-z_][A-Za-z0-9_]*\b"
)
RUST_TEST_ATTR_RE = re.compile(
    r"^#\[\s*(?:[A-Za-z_][A-Za-z0-9_]*::)*test(?:\s*\([^)]*\))?\s*\]$"
)
RUST_CFG_ATTR_TEST_RE = re.compile(
    r"^#\[\s*cfg_attr\s*\((.+),\s*(?:[A-Za-z_][A-Za-z0-9_]*::)*test(?:\s*\([^)]*\))?\s*\)\s*\]$",
    re.DOTALL,
)
RUST_CFG_ATTR_RE = re.compile(r"^#\[\s*cfg\s*\((.*)\)\s*\]$", re.DOTALL)
RUST_DEAD_CODE_ALLOW_RE = re.compile(r"^#\[\s*(?:allow|expect)\s*\([^)]*\bdead_code\b[^)]*\)\s*\]$")
RUST_CFG_KV_RE = re.compile(r'^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"([^"]*)"$')
RUST_CFG_TEST_WORD_RE = re.compile(r"\btest\b")
RUST_STMT_PREFIX_RE = re.compile(r"^(?:let|return|assert(?:_eq|_ne)?!)\b")


def build_line_offsets(text: str) -> list[int]:
    """Builds sorted 0-based byte/char start offsets of each line for O(log N) line lookup."""
    offsets = [0]
    find = text.find
    pos = find("\n")
    while pos >= 0:
        offsets.append(pos + 1)
        pos = find("\n", pos + 1)
    return offsets


def offset_to_line(line_offsets: list[int], offset: int) -> int:
    """Converts a 0-based character offset to a 1-based line number using precomputed offsets."""
    return bisect.bisect_right(line_offsets, offset)


def split_rust_production_text(text: str) -> str:
    """Returns Rust source preceding the first top-level #[cfg(test)] or #[cfg(all(test, ...))] block."""
    if "#[cfg(" not in text:
        return text
    match = RUST_CFG_TEST_BLOCK_RE.search(text)
    return text[: match.start()] if match else text


def split_rust_production_lines(text: str) -> list[str]:
    """Returns lines before the first top-level #[cfg(test)] or #[cfg(all(test, ...))] block."""
    return split_rust_production_text(text).splitlines()


def strip_rust_test_module(text: str) -> str:
    """Returns Rust source preceding the trailing `#[cfg(test)] mod tests` block."""
    if "#[cfg(" not in text:
        return text
    match = RUST_TRAILING_TEST_MOD_RE.search(text)
    return text[: match.start()] if match else text


def _blank_preserving_newlines(segment: str) -> str:
    """Replaces all non-newline characters in `segment` with spaces."""
    if "\n" not in segment:
        return " " * len(segment)
    return NON_NEWLINE_RUN_RE.sub(lambda match: " " * len(match.group(0)), segment)


def _find_rust_block_comment_end(text: str, start_after_open: int) -> int:
    """Finds the end index of a possibly nested Rust `/* ... */` block comment."""
    depth = 1
    cursor = start_after_open
    for edge in RUST_BLOCK_COMMENT_EDGE_RE.finditer(text, cursor):
        if edge.group(0) == "/*":
            depth += 1
        else:
            depth -= 1
            if depth == 0:
                return edge.end()
    return len(text)


def _scan_rust_masked(text: str) -> tuple[str, str]:
    """Single-pass C-regex scanner returning `(comment_free, masked)` for Rust source."""
    length = len(text)
    comment_free_pieces: list[str] = []
    masked_pieces: list[str] = []
    cursor = 0
    search = RUST_FAST_TOKEN_RE.search
    ident_chars = _ASCII_IDENT_CHARS
    while cursor < length:
        match = search(text, cursor)
        if match is None:
            tail = text[cursor:]
            comment_free_pieces.append(tail)
            masked_pieces.append(tail)
            break
        start = match.start()
        token = match.group(0)
        if token == '"':
            hashes_start = start
            while hashes_start > cursor and text[hashes_start - 1] == "#":
                hashes_start -= 1
            prefix_start = -1
            if hashes_start > cursor and text[hashes_start - 1] == "r":
                cand_start = hashes_start - 1
                if cand_start > cursor and text[cand_start - 1] in ("b", "c"):
                    cand_start -= 1
                if cand_start == 0 or text[cand_start - 1] not in ident_chars:
                    prefix_start = cand_start
            if prefix_start >= 0:
                if prefix_start > cursor:
                    code_seg = text[cursor:prefix_start]
                    comment_free_pieces.append(code_seg)
                    masked_pieces.append(code_seg)
                closing = '"' + ("#" * (start - hashes_start))
                close_idx = text.find(closing, start + 1)
                end = length if close_idx < 0 else close_idx + len(closing)
                raw_seg = text[prefix_start:end]
                comment_free_pieces.append(raw_seg)
                masked_pieces.append(_blank_preserving_newlines(raw_seg))
                cursor = end
            else:
                if start > cursor:
                    code_seg = text[cursor:start]
                    comment_free_pieces.append(code_seg)
                    masked_pieces.append(code_seg)
                next_q = text.find('"', start + 1)
                next_bs = text.find("\\", start + 1)
                if next_bs < 0 or (0 <= next_q < next_bs):
                    end = length if next_q < 0 else next_q + 1
                else:
                    str_match = RUST_NORMAL_STRING_RE.match(text, start)
                    end = str_match.end() if str_match is not None else length
                str_seg = text[start:end]
                comment_free_pieces.append(str_seg)
                masked_pieces.append(_blank_preserving_newlines(str_seg))
                cursor = end
        elif token == "/*":
            if start > cursor:
                code_seg = text[cursor:start]
                comment_free_pieces.append(code_seg)
                masked_pieces.append(code_seg)
            end = _find_rust_block_comment_end(text, match.end())
            blank = _blank_preserving_newlines(text[start:end])
            comment_free_pieces.append(blank)
            masked_pieces.append(blank)
            cursor = end
        elif token[0] == "/":
            if start > cursor:
                code_seg = text[cursor:start]
                comment_free_pieces.append(code_seg)
                masked_pieces.append(code_seg)
            blank = " " * len(token)
            comment_free_pieces.append(blank)
            masked_pieces.append(blank)
            cursor = match.end()
        else:
            if start > cursor:
                code_seg = text[cursor:start]
                comment_free_pieces.append(code_seg)
                masked_pieces.append(code_seg)
            comment_free_pieces.append(token)
            masked_pieces.append(_blank_preserving_newlines(token))
            cursor = match.end()
    return "".join(comment_free_pieces), "".join(masked_pieces)


def mask_rust_non_code(text: str) -> str:
    """Replaces Rust comments, strings, and char literals with spaces while preserving line offsets."""
    return _scan_rust_masked(text)[1]


def mask_rust_comments_only(text: str) -> str:
    """Replaces Rust `//` and `/* ... */` comments with spaces while keeping string literals intact."""
    return _scan_rust_masked(text)[0]


def _get_rust_scanned(
    path: pathlib.Path,
    text: str,
    scan_cache: dict[pathlib.Path, tuple[str, str]] | None,
    masked_cache: dict[pathlib.Path, str] | None = None,
) -> tuple[str, str]:
    """Returns cached `(comment_free, masked)` for `path`, scanning once per file."""
    if scan_cache is not None:
        cached = scan_cache.get(path)
        if cached is not None:
            return cached
        scanned = _scan_rust_masked(text)
        scan_cache[path] = scanned
        if masked_cache is not None:
            masked_cache[path] = scanned[1]
        return scanned
    scanned = _scan_rust_masked(text)
    if masked_cache is not None:
        masked_cache[path] = scanned[1]
    return scanned


def _split_cfg_arguments(argument_text: str) -> list[str]:
    """Splits a Rust `cfg(...)` argument list on top-level commas."""
    parts: list[str] = []
    depth = 0
    in_string = False
    start = 0
    for index, character in enumerate(argument_text):
        if character == '"' and (index == 0 or argument_text[index - 1] != "\\"):
            in_string = not in_string
        elif not in_string:
            if character == "(":
                depth += 1
            elif character == ")":
                depth -= 1
            elif character == "," and depth == 0:
                piece = argument_text[start:index].strip()
                if piece:
                    parts.append(piece)
                start = index + 1
    tail = argument_text[start:].strip()
    if tail:
        parts.append(tail)
    return parts


def eval_rust_cfg_predicate(expression: str, target_os: str) -> bool | None:
    """Evaluates a Rust `cfg(...)` predicate for `linux` or `windows`; returns None if unknown."""
    trimmed = expression.strip()
    if not trimmed:
        return None
    for operator in ("not", "all", "any"):
        prefix = f"{operator}("
        if trimmed.startswith(prefix) and trimmed.endswith(")"):
            inner = trimmed[len(prefix) : -1]
            operands = [
                eval_rust_cfg_predicate(part, target_os) for part in _split_cfg_arguments(inner)
            ]
            if operator == "not":
                if len(operands) != 1 or operands[0] is None:
                    return None
                return not operands[0]
            if operator == "all":
                if any(value is False for value in operands):
                    return False
                if all(value is True for value in operands):
                    return True
                return None
            if any(value is True for value in operands):
                return True
            if all(value is False for value in operands):
                return False
            return None

    if trimmed == "test":
        return True
    if trimmed == "unix":
        return target_os == "linux"
    if trimmed == "windows":
        return target_os == "windows"

    key_value = RUST_CFG_KV_RE.match(trimmed)
    if key_value:
        key, value = key_value.group(1), key_value.group(2)
        if key == "target_os":
            return value == target_os
        if key == "target_family":
            if value == "unix":
                return target_os == "linux"
            if value == "windows":
                return target_os == "windows"
            return False
    return None


def _scan_balanced_delimiter(
    masked: str,
    open_index: int,
    open_char: str,
    close_char: str,
    end: int | None = None,
) -> int:
    """Returns the index right after the matching `close_char`, or `end`/`len(masked)` if unbalanced."""
    limit = len(masked) if end is None else end
    find = masked.find
    if open_index >= limit or masked[open_index] != open_char:
        open_index = find(open_char, open_index, limit)
        if open_index < 0:
            return limit
    depth = 1
    pos = open_index + 1
    next_open = find(open_char, pos, limit)
    next_close = find(close_char, pos, limit)
    while next_close >= 0:
        if 0 <= next_open < next_close:
            depth += 1
            next_open = find(open_char, next_open + 1, limit)
        else:
            depth -= 1
            if depth == 0:
                return next_close + 1
            next_close = find(close_char, next_close + 1, limit)
    return limit


def _eval_cfg_attributes(
    attributes: list[str],
    parent_linux: bool = True,
    parent_windows: bool = True,
) -> tuple[bool, bool, bool, bool, bool]:
    """Evaluates attributes on a Rust item: (active_linux, active_windows, is_test, is_cfg_test, allows_dead_code)."""
    active_linux = parent_linux
    active_windows = parent_windows
    is_test = False
    is_cfg_test = False
    allows_dead_code = False
    for attribute in attributes:
        if "test" in attribute and RUST_TEST_ATTR_RE.match(attribute):
            is_test = True
        if "cfg_attr" in attribute:
            cfg_attr_test = RUST_CFG_ATTR_TEST_RE.match(attribute)
            if cfg_attr_test:
                is_test = True
                condition = cfg_attr_test.group(1)
                if eval_rust_cfg_predicate(condition, "linux") is False:
                    active_linux = False
                if eval_rust_cfg_predicate(condition, "windows") is False:
                    active_windows = False
        if "dead_code" in attribute and RUST_DEAD_CODE_ALLOW_RE.match(attribute):
            allows_dead_code = True
        if "cfg" in attribute:
            cfg_match = RUST_CFG_ATTR_RE.match(attribute)
            if cfg_match:
                cfg_body = cfg_match.group(1)
                if "test" in cfg_body and RUST_CFG_TEST_WORD_RE.search(cfg_body):
                    is_cfg_test = True
                if eval_rust_cfg_predicate(cfg_body, "linux") is False:
                    active_linux = False
                if eval_rust_cfg_predicate(cfg_body, "windows") is False:
                    active_windows = False
    return active_linux, active_windows, is_test, is_cfg_test, allows_dead_code


def _parse_rust_top_level_items(
    raw_text: str,
    masked_text: str,
    region_start: int,
    region_end: int,
    parent_linux: bool = True,
    parent_windows: bool = True,
) -> list[dict[str, object]]:
    """Splits a Rust module or file span into top-level items with platform cfg and nested mod metadata."""
    items: list[dict[str, object]] = []
    cursor = region_start
    line_num = raw_text.count("\n", 0, region_start) + 1
    line_pos = region_start
    ws_search = NON_WS_RE.search
    delim_finditer = RUST_DELIM_RE.finditer
    while cursor < region_end:
        ws_match = ws_search(masked_text, cursor, region_end)
        if ws_match is None:
            break
        cursor = ws_match.start()

        if masked_text.startswith("#![", cursor):
            cursor = _scan_balanced_delimiter(masked_text, cursor + 2, "[", "]", region_end)
            continue

        attributes: list[str] = []
        while cursor < region_end:
            ws_match = ws_search(masked_text, cursor, region_end)
            if ws_match is None:
                cursor = region_end
                break
            cursor = ws_match.start()
            if masked_text.startswith("#[", cursor) and not masked_text.startswith("#![", cursor):
                attr_end = _scan_balanced_delimiter(masked_text, cursor + 1, "[", "]", region_end)
                attributes.append(raw_text[cursor:attr_end].strip())
                cursor = attr_end
                continue
            break

        if cursor >= region_end:
            break

        item_start = cursor
        semicolon_terminated = bool(
            RUST_SEMICOLON_ITEM_RE.match(masked_text, item_start, region_end)
            or RUST_CONST_VALUE_ITEM_RE.match(masked_text, item_start, region_end)
        )
        brace_depth = 0
        paren_depth = 0
        bracket_depth = 0
        item_end = region_end
        for delim in delim_finditer(masked_text, cursor, region_end):
            character = delim.group(0)
            if character == "{":
                if (
                    brace_depth == 0
                    and paren_depth == 0
                    and bracket_depth == 0
                    and not semicolon_terminated
                ):
                    item_end = _scan_balanced_delimiter(
                        masked_text, delim.start(), "{", "}", region_end
                    )
                    break
                brace_depth += 1
            elif character == "}":
                brace_depth -= 1
                if brace_depth == 0 and paren_depth == 0 and bracket_depth == 0:
                    if not semicolon_terminated:
                        item_end = delim.end()
                        break
            elif character == "(":
                paren_depth += 1
            elif character == ")":
                paren_depth -= 1
            elif character == "[":
                bracket_depth += 1
            elif character == "]":
                bracket_depth -= 1
            elif (
                character == ";"
                and brace_depth == 0
                and paren_depth == 0
                and bracket_depth == 0
            ):
                item_end = delim.end()
                break
        cursor = item_end

        masked_item = masked_text[item_start:item_end]
        if attributes:
            active_linux, active_windows, is_test, is_cfg_test, allows_dead_code = (
                _eval_cfg_attributes(attributes, parent_linux, parent_windows)
            )
            path_attr_value: str | None = None
            for attribute in attributes:
                if "path" in attribute:
                    path_match = RUST_PATH_ATTR_RE.match(attribute)
                    if path_match:
                        path_attr_value = path_match.group(1)
        else:
            active_linux = parent_linux
            active_windows = parent_windows
            is_test = False
            is_cfg_test = False
            allows_dead_code = False
            path_attr_value = None

        body_start = item_start
        body_end = item_end

        inline_mod_match = RUST_INLINE_MOD_RE.match(masked_item)
        if inline_mod_match:
            kind = "mod"
            name = inline_mod_match.group(1)
            brace_open = item_start + inline_mod_match.end() - 1
            body_start = brace_open + 1
            body_end = max(body_start, item_end - 1)
            scan_code = masked_item
        else:
            external_mod_match = RUST_EXTERNAL_MOD_RE.match(masked_item)
            if external_mod_match:
                kind = "ext_mod"
                name = external_mod_match.group(1)
                scan_code = ""
            else:
                fn_match = RUST_PRIVATE_FREE_FN_RE.match(masked_item)
                if fn_match:
                    if not is_test and not allows_dead_code:
                        kind = "helper"
                        name = fn_match.group(1)
                        scan_code = masked_item[fn_match.end() :]
                    else:
                        kind = "root"
                        name = ""
                        scan_code = masked_item
                else:
                    scoped_item_match = RUST_SCOPED_HELPER_ITEM_RE.match(masked_item)
                    if scoped_item_match:
                        if not allows_dead_code and scoped_item_match.group(1) != "_":
                            kind = "helper"
                            name = scoped_item_match.group(1)
                            scan_code = masked_item[scoped_item_match.end() :]
                        else:
                            kind = "root"
                            name = ""
                            scan_code = masked_item
                    else:
                        impl_match = RUST_IMPL_TARGET_RE.match(masked_item)
                        if impl_match:
                            kind = "impl"
                            name = impl_match.group(1)
                            scan_code = masked_item
                        elif masked_item.startswith(("use ", "pub use ", "pub(")) and "use " in masked_item.split("{", 1)[0]:
                            kind = "use"
                            name = ""
                            scan_code = masked_item
                        else:
                            kind = "root"
                            name = ""
                            scan_code = masked_item

        line_num += raw_text.count("\n", line_pos, item_start)
        line_pos = item_start
        items.append(
            {
                "kind": kind,
                "name": name,
                "line": line_num,
                "start": item_start,
                "end": item_end,
                "body_start": body_start,
                "body_end": body_end,
                "active_linux": active_linux,
                "active_windows": active_windows,
                "is_test": is_test,
                "is_cfg_test": is_cfg_test,
                "path_attr": path_attr_value,
                "scan_code": scan_code,
            }
        )
    return items


def _get_parsed_rust_items(
    path: pathlib.Path,
    raw_text: str,
    masked_text: str,
    span_start: int,
    span_end: int,
    parent_linux: bool,
    parent_windows: bool,
    items_cache: dict[tuple[pathlib.Path, int, int], list[dict[str, object]]] | None = None,
) -> list[dict[str, object]]:
    """Returns parsed top-level Rust items for `(path, span_start, span_end)`, reusing cached parses."""
    if items_cache is None:
        return _parse_rust_top_level_items(
            raw_text, masked_text, span_start, span_end, parent_linux, parent_windows
        )
    cache_key = (path, span_start, span_end)
    base_items = items_cache.get(cache_key)
    if base_items is None:
        base_items = _parse_rust_top_level_items(
            raw_text, masked_text, span_start, span_end, True, True
        )
        items_cache[cache_key] = base_items
    if parent_linux and parent_windows:
        return base_items
    return [
        {
            **item,
            "active_linux": parent_linux and bool(item["active_linux"]),
            "active_windows": parent_windows and bool(item["active_windows"]),
        }
        for item in base_items
    ]


def _blank_span(chars: list[str], start: int, end: int) -> None:
    """Replaces non-newline characters in `chars[start:end]` with spaces."""
    for idx in range(start, min(end, len(chars))):
        if chars[idx] != "\n":
            chars[idx] = " "


def _mask_rust_os_gated_blocks(
    raw_text: str,
    masked_text: str,
    target_os: str,
) -> tuple[str, str]:
    """Blanks `#[cfg(...)]` items/blocks inactive on `target_os` while preserving line offsets."""
    if "#[cfg" not in masked_text:
        return raw_text, masked_text
    raw_chars = list(raw_text)
    masked_chars = list(masked_text)
    length = len(masked_text)
    cursor = 0
    while cursor < length:
        pos = masked_text.find("#[", cursor)
        if pos < 0:
            break
        if pos + 2 < length and masked_text[pos + 2] == "!":
            cursor = pos + 3
            continue
        attr_end = _scan_balanced_delimiter(masked_text, pos + 1, "[", "]")
        attr_text = raw_text[pos:attr_end].strip()
        cfg_match = RUST_CFG_ATTR_RE.match(attr_text)
        if cfg_match is None or eval_rust_cfg_predicate(cfg_match.group(1), target_os) is not False:
            cursor = attr_end
            continue

        next_cursor = attr_end
        while next_cursor < length:
            while next_cursor < length and masked_text[next_cursor].isspace():
                next_cursor += 1
            if masked_text.startswith("#[", next_cursor):
                next_cursor = _scan_balanced_delimiter(masked_text, next_cursor + 1, "[", "]")
                continue
            break

        if next_cursor >= length:
            _blank_span(raw_chars, pos, length)
            _blank_span(masked_chars, pos, length)
            break

        if masked_text[next_cursor] == "{":
            block_end = _scan_balanced_delimiter(masked_text, next_cursor, "{", "}")
            _blank_span(raw_chars, pos, block_end)
            _blank_span(masked_chars, pos, block_end)
            cursor = block_end
            continue

        semicolon_only = bool(
            RUST_SEMICOLON_ITEM_RE.match(masked_text, next_cursor)
            or RUST_CONST_VALUE_ITEM_RE.match(masked_text, next_cursor)
            or RUST_STMT_PREFIX_RE.match(masked_text, next_cursor)
        )
        scan = next_cursor
        brace_depth = 0
        paren_depth = 0
        bracket_depth = 0
        stmt_end = length
        while scan < length:
            ch = masked_text[scan]
            if ch == "{":
                brace_depth += 1
            elif ch == "}":
                if brace_depth == 0:
                    stmt_end = scan
                    break
                brace_depth -= 1
                if brace_depth == 0 and paren_depth == 0 and bracket_depth == 0 and not semicolon_only:
                    stmt_end = scan + 1
                    break
            elif ch == "(":
                paren_depth += 1
            elif ch == ")":
                paren_depth = max(0, paren_depth - 1)
            elif ch == "[":
                bracket_depth += 1
            elif ch == "]":
                bracket_depth = max(0, bracket_depth - 1)
            elif ch == ";" and brace_depth == 0 and paren_depth == 0 and bracket_depth == 0:
                stmt_end = scan + 1
                break
            scan += 1

        _blank_span(raw_chars, pos, stmt_end)
        _blank_span(masked_chars, pos, stmt_end)
        cursor = max(stmt_end, attr_end)

    return "".join(raw_chars), "".join(masked_chars)


def _iter_balanced_calls(
    raw_text: str,
    masked_text: str,
    callee_re: re.Pattern[str],
    require_word_boundary: bool = False,
) -> list[tuple[int, int, int]]:
    """Returns `(match_start, arg_start, arg_end)` tuples for every balanced call matching `callee_re`."""
    results: list[tuple[int, int, int]] = []
    ident_chars = _ASCII_IDENT_CHARS
    for match in callee_re.finditer(masked_text):
        start = match.start()
        if require_word_boundary and start > 0 and masked_text[start - 1] in ident_chars:
            continue
        open_paren = match.end() - 1
        close_after = _scan_balanced_delimiter(masked_text, open_paren, "(", ")")
        if close_after > open_paren + 1:
            results.append((start, open_paren + 1, close_after - 1))
    return results


def _split_top_level_commas(raw_slice: str, masked_slice: str) -> list[tuple[str, str]]:
    """Splits `(raw_slice, masked_slice)` on commas outside nested delimiters."""
    parts: list[tuple[str, str]] = []
    depth = 0
    start = 0
    for idx, ch in enumerate(masked_slice):
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            parts.append((raw_slice[start:idx].strip(), masked_slice[start:idx].strip()))
            start = idx + 1
    tail_raw = raw_slice[start:].strip()
    tail_masked = masked_slice[start:].strip()
    if tail_raw:
        parts.append((tail_raw, tail_masked))
    return parts
