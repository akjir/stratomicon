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

if [[ ! -f "${MANIFEST_PATH}" ]]; then
    echo "Missing plugin.nom at package root: ${MANIFEST_PATH}" >&2
    exit 1
fi

OUTPUT_PATH="${2:-}"

python3 - "${REPOSITORY_ROOT}" "${PLUGIN_DIR}" "${OUTPUT_PATH}" <<'PY'
import os
import re
import sys
import zipfile

repo_root = sys.argv[1]
plugin_dir = sys.argv[2]
explicit_output = sys.argv[3]
manifest_path = os.path.join(plugin_dir, "plugin.nom")

with open(manifest_path, "r", encoding="utf-8") as handle:
    manifest_text = handle.read()

spec_match = re.search(r'(?m)^\s*plugin_spec\s+0\.3\.0\s*$', manifest_text)
id_match = re.search(r'(?m)^\s*id\s+([a-z][a-z0-9-]{0,31})\s*$', manifest_text)
version_match = re.search(r'(?m)^\s*version\s+([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\s*$', manifest_text)
if not spec_match or not id_match or not version_match:
    sys.stderr.write("Could not extract STRAT-PLUGIN 0.3.0 plugin_spec, id, and version from plugin.nom\n")
    sys.exit(1)

plugin_id = id_match.group(1)
if plugin_id == "core":
    sys.stderr.write("Plugin id must not be reserved namespace 'core'\n")
    sys.exit(1)
plugin_version = version_match.group(1)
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
            if not name.startswith(".") and name not in excluded_top_dirs
        )
    else:
        dirnames[:] = sorted(name for name in dirnames if not name.startswith("."))

    for filename in sorted(filenames):
        if filename.startswith(".") or filename.endswith(".nomp"):
            continue
        full_path = os.path.join(root, filename)
        if os.path.islink(full_path):
            continue
        rel_path = os.path.relpath(full_path, plugin_dir).replace(os.sep, "/")
        files_to_pack.append((full_path, rel_path))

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
