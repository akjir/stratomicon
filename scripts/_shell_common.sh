#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

# Shared cross-OS shell helpers for Stratomicon automation scripts.
# Intended to be sourced by scripts/*.sh.

if [[ -z "${PYTHON_CMD+x}" ]]; then
    PYTHON_CMD=()
fi

_stratomicon_python_candidate_ok() {
    local bin="$1"
    shift
    local resolved=""
    resolved="$(command -v "$bin" 2>/dev/null || true)"
    [[ -n "$resolved" ]] || return 1
    case "$resolved" in
        *WindowsApps*|*windowsapps*)
            return 1
            ;;
    esac
    "$bin" "$@" -B -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1
}

resolve_python_cmd() {
    if ((${#PYTHON_CMD[@]} > 0)); then
        return 0
    fi
    if [[ -n "${PYTHON:-}" ]] && _stratomicon_python_candidate_ok "$PYTHON"; then
        PYTHON_CMD=("$PYTHON" -B)
        return 0
    fi
    case "$(uname -s)" in
        MINGW*|MSYS*|CYGWIN*)
            if _stratomicon_python_candidate_ok python; then
                PYTHON_CMD=(python -B)
                return 0
            fi
            ;;
    esac
    if command -v python3 >/dev/null 2>&1 && _stratomicon_python_candidate_ok python3; then
        PYTHON_CMD=(python3 -B)
    elif _stratomicon_python_candidate_ok python; then
        PYTHON_CMD=(python -B)
    elif _stratomicon_python_candidate_ok py -3; then
        PYTHON_CMD=(py -3 -B)
    else
        echo "Python 3.11+ is required to run Stratomicon scripts." >&2
        return 1
    fi
}

to_native_path() {
    local target="${1:-}"
    if [[ -n "$target" ]] && command -v cygpath >/dev/null 2>&1; then
        cygpath -w "$target" | tr -d '\r'
    else
        printf '%s\n' "$target"
    fi
}
