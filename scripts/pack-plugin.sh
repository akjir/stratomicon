#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 ]]; then
    echo "Usage: $0 <plugin-directory> [output.nomp]" >&2
    exit 1
fi

REPOSITORY_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_DIR="$(cd "$1" && pwd)"
MANIFEST_PATH="${PLUGIN_DIR}/plugin.nom"

if [[ -L "${MANIFEST_PATH}" || ! -f "${MANIFEST_PATH}" ]]; then
    echo "Missing or symlinked plugin.nom at package root: ${MANIFEST_PATH}" >&2
    exit 1
fi

OUTPUT_PATH="${2:-}"

resolve_python_cmd() {
    case "$(uname -s)" in
        MINGW*|MSYS*|CYGWIN*)
            if command -v python >/dev/null 2>&1 && python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
                PYTHON_CMD=(python)
                return 0
            fi
            ;;
    esac
    if command -v python3 >/dev/null 2>&1 && python3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
        PYTHON_CMD=(python3)
    elif command -v python >/dev/null 2>&1 && python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
        PYTHON_CMD=(python)
    elif command -v py >/dev/null 2>&1 && py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
        PYTHON_CMD=(py -3)
    else
        echo "Python 3.11+ is required to run scripts/pack-plugin.sh." >&2
        return 1
    fi
}

to_host_path() {
    local raw_path="$1"
    if [[ -n "${raw_path}" ]] && command -v cygpath >/dev/null 2>&1; then
        cygpath -w "${raw_path}"
    else
        printf '%s\n' "${raw_path}"
    fi
}

resolve_python_cmd
HOST_REPOSITORY_ROOT="$(to_host_path "${REPOSITORY_ROOT}")"
HOST_PLUGIN_DIR="$(to_host_path "${PLUGIN_DIR}")"
HOST_OUTPUT_PATH="$(to_host_path "${OUTPUT_PATH}")"

"${PYTHON_CMD[@]}" - "${HOST_REPOSITORY_ROOT}" "${HOST_PLUGIN_DIR}" "${HOST_OUTPUT_PATH}" <<'PY'
import os
import re
import sys
import zipfile

repo_root = sys.argv[1]
plugin_dir = sys.argv[2]
explicit_output = sys.argv[3]
manifest_path = os.path.join(plugin_dir, "plugin.nom")

if os.path.islink(manifest_path) or not os.path.isfile(manifest_path):
    sys.stderr.write(f"Missing or symlinked plugin.nom at package root: {manifest_path}\n")
    sys.exit(1)

with open(manifest_path, "r", encoding="utf-8") as handle:
    manifest_text = handle.read()


def strip_nom_comment(line: str) -> str:
    in_string = False
    escaped = False
    for index, character in enumerate(line):
        if in_string:
            if escaped:
                escaped = False
            elif character == "\\":
                escaped = True
            elif character == '"':
                in_string = False
        elif character == '"':
            in_string = True
        elif character == "#":
            return line[:index]
    return line


plugin_open_pattern = re.compile(r"^plugin\s+[0-9A-Za-z]{10}\s+\S+\s*\{(?:\s*#.*)?$")
spec_pattern = re.compile(r"^plugin_spec\s+0\.4\.0(?:\s*#.*)?$")
id_pattern = re.compile(r"^id\s+([a-z][a-z0-9-]{0,31})(?:\s*#.*)?$")
version_pattern = re.compile(
    r"^version\s+([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?:\s*#.*)?$"
)

saw_nom_header = False
in_plugin_header = False
has_spec = False
plugin_id = None
plugin_version = None

for raw_line in manifest_text.splitlines():
    code = strip_nom_comment(raw_line).strip()
    if not code:
        continue
    if not saw_nom_header:
        if code != "NOM 1.0.0":
            break
        saw_nom_header = True
        continue
    if not in_plugin_header:
        if plugin_open_pattern.match(code):
            in_plugin_header = True
            continue
        break
    if code == "}" or code.endswith("{"):
        break
    if spec_pattern.match(code):
        if has_spec:
            sys.stderr.write("Duplicate plugin_spec field in plugin.nom\n")
            sys.exit(1)
        has_spec = True
        continue
    id_match = id_pattern.match(code)
    if id_match:
        if plugin_id is not None:
            sys.stderr.write("Duplicate id field in plugin.nom\n")
            sys.exit(1)
        plugin_id = id_match.group(1)
        continue
    version_match = version_pattern.match(code)
    if version_match:
        if plugin_version is not None:
            sys.stderr.write("Duplicate version field in plugin.nom\n")
            sys.exit(1)
        plugin_version = version_match.group(1)

if not has_spec or plugin_id is None or plugin_version is None:
    sys.stderr.write("Could not extract STRAT-PLUGIN 0.4.0 plugin_spec, id, and version from plugin.nom\n")
    sys.exit(1)

if plugin_id == "core":
    sys.stderr.write("Plugin id must not be reserved namespace 'core'\n")
    sys.exit(1)

output_path = explicit_output or os.path.join(
    repo_root,
    "dist",
    "plugins",
    f"{plugin_id}-{plugin_version}.nomp",
)

excluded_top_dirs = {"wasm", "target", "node_modules", "tests"}
files_to_pack = []

for root, dirnames, filenames in os.walk(plugin_dir):
    rel_root = os.path.relpath(root, plugin_dir)
    if rel_root == ".":
        dirnames[:] = sorted(
            name for name in dirnames
            if not name.startswith(".")
            and name.lower() not in excluded_top_dirs
            and not os.path.islink(os.path.join(root, name))
        )
    else:
        dirnames[:] = sorted(
            name for name in dirnames
            if not name.startswith(".") and not os.path.islink(os.path.join(root, name))
        )

    for filename in sorted(filenames):
        if filename.startswith(".") or filename.lower().endswith(".nomp"):
            continue
        if rel_root == "." and filename.lower() in excluded_top_dirs:
            continue
        full_path = os.path.join(root, filename)
        if os.path.islink(full_path) or not os.path.isfile(full_path):
            continue
        rel_path = os.path.relpath(full_path, plugin_dir).replace(os.sep, "/")
        files_to_pack.append((full_path, rel_path))

if not any(rel_path == "plugin.nom" for _, rel_path in files_to_pack):
    sys.stderr.write("Missing regular plugin.nom in package contents\n")
    sys.exit(1)

files_to_pack.sort(key=lambda pair: pair[1])
os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)

with zipfile.ZipFile(output_path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
    for full_path, rel_path in files_to_pack:
        info = zipfile.ZipInfo(rel_path)
        info.compress_type = zipfile.ZIP_DEFLATED
        info.date_time = (2026, 1, 1, 0, 0, 0)
        with open(full_path, "rb") as source:
            archive.writestr(info, source.read())

print(f"Packed {output_path} ({os.path.getsize(output_path)} bytes, {len(files_to_pack)} files)")
PY
