#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Best-effort Antigravity conversation title sync for /wt-task, /wt-campaign, and /wt-merge."""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request

sys.dont_write_bytecode = True

WT_PREFIX_RE = re.compile(r"^\s*(WTC?)\s*:\s*(?:MERGE\s*:\s*(?:RUN\s*:\s*)?)?")
VALID_ADDRESS_RE = re.compile(r"^[A-Za-z0-9._:\[\]-]+$")
TRUTHY_VALUES = {"1", "true", "yes", "on"}
VALID_PREFIXES = ("WT", "WTC")
DEFAULT_PREFIX = "WT"
MODE_SUFFIXES = {
    "active": "",
    "ready": "MERGE: ",
    "merging": "MERGE: RUN: ",
}


def normalize_whitespace(raw_text: str) -> str:
    """Collapses repeated whitespace into single spaces."""
    return " ".join(raw_text.split())


def strip_wt_prefixes(title: str) -> tuple[str, str | None]:
    """Strips repeated leading WT(C):, WT(C): MERGE:, and WT(C): MERGE: RUN: prefixes."""
    current = title
    detected_prefix: str | None = None
    while True:
        match = WT_PREFIX_RE.match(current)
        if not match:
            break
        if detected_prefix is None:
            detected_prefix = match.group(1)
        current = current[match.end() :]
    return normalize_whitespace(current), detected_prefix


def resolve_root_prefix(
    explicit_prefix: str | None,
    detected_prefix: str | None,
    require_existing_prefix: bool,
) -> str:
    """Resolves the root prefix (WT or WTC) while preserving cross-conversation isolation."""
    if require_existing_prefix:
        return detected_prefix or DEFAULT_PREFIX
    if explicit_prefix is not None:
        return explicit_prefix
    return detected_prefix or DEFAULT_PREFIX


def compute_target_title(
    mode: str,
    current_title: str,
    fallback: str,
    require_existing_prefix: bool = False,
    prefix: str | None = None,
) -> str | None:
    """Computes the desired title for mode, or None when no update is needed."""
    if prefix is not None and prefix not in VALID_PREFIXES:
        raise ValueError(f"Unsupported title prefix: {prefix}")

    normalized_current = normalize_whitespace(current_title)
    base_title, detected_prefix = strip_wt_prefixes(normalized_current)
    fallback_base, _ = strip_wt_prefixes(fallback)

    if mode == "clear":
        if detected_prefix is None or not base_title:
            return None
        return base_title if base_title != normalized_current else None

    if require_existing_prefix and detected_prefix is None:
        return None

    effective_base = base_title or fallback_base
    if not effective_base:
        return None

    root_prefix = resolve_root_prefix(prefix, detected_prefix, require_existing_prefix)
    suffix = MODE_SUFFIXES[mode]
    desired = f"{root_prefix}: {suffix}{effective_base}"
    return desired if desired != normalized_current else None


def post_conversation_rpc(
    opener: urllib.request.OpenerDirector,
    address: str,
    csrf_token: str,
    method: str,
    payload: dict[str, object],
    timeout_seconds: float,
) -> dict[str, object]:
    """Calls a Connect HTTP+JSON ConversationService method on the local language server."""
    url = f"http://{address}/product.v1.ConversationService/{method}"
    encoded_body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=encoded_body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": csrf_token,
        },
    )
    with opener.open(request, timeout=timeout_seconds) as response:
        raw_response = response.read().decode("utf-8", errors="replace")
    parsed = json.loads(raw_response)
    if not isinstance(parsed, dict):
        raise ValueError(f"Unexpected ConversationService response type: {type(parsed).__name__}")
    return parsed


def extract_current_title(conversation: dict[str, object]) -> str:
    """Extracts annotations.title from a Conversation payload."""
    annotations = conversation.get("annotations")
    if not isinstance(annotations, dict):
        return ""
    raw_title = annotations.get("title")
    return raw_title if isinstance(raw_title, str) else ""


def sync_single_conversation(
    opener: urllib.request.OpenerDirector,
    address: str,
    csrf_token: str,
    conversation_id: str,
    mode: str,
    fallback: str,
    require_existing_prefix: bool,
    timeout_seconds: float,
    prefix: str | None = None,
) -> tuple[str, str]:
    """Reads and updates one conversation title if a state transition is needed."""
    conversation = post_conversation_rpc(
        opener,
        address,
        csrf_token,
        "GetConversation",
        {"conversationId": conversation_id},
        timeout_seconds,
    )
    current_title = extract_current_title(conversation)
    desired_title = compute_target_title(
        mode=mode,
        current_title=current_title,
        fallback=fallback,
        require_existing_prefix=require_existing_prefix,
        prefix=prefix,
    )
    if desired_title is None:
        return "unchanged", current_title

    post_conversation_rpc(
        opener,
        address,
        csrf_token,
        "UpdateConversation",
        {
            "conversationId": conversation_id,
            "annotations": {"title": desired_title},
        },
        timeout_seconds,
    )
    return "updated", desired_title


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Sync Antigravity conversation title for /wt-task, /wt-campaign, and /wt-merge."
    )
    parser.add_argument("mode", choices=("active", "ready", "merging", "clear"))
    parser.add_argument("--prefix", choices=VALID_PREFIXES, default=None)
    parser.add_argument("--fallback", default="")
    parser.add_argument("--extra-conversation-id", action="append", default=[])
    parser.add_argument("--timeout", type=float, default=3.0)
    parser.add_argument("--quiet", action="store_true")
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args(argv)

    disabled = os.environ.get("STRATOMICON_WT_DISABLE_TITLE", "").strip().lower()
    if disabled in TRUTHY_VALUES:
        return 0

    address = os.environ.get("ANTIGRAVITY_LS_ADDRESS", "").strip()
    csrf_token = os.environ.get("ANTIGRAVITY_CSRF_TOKEN", "")
    current_conversation_id = os.environ.get("ANTIGRAVITY_CONVERSATION_ID", "").strip()
    if not address or not VALID_ADDRESS_RE.match(address):
        return 0

    targets: list[tuple[str, bool]] = []
    seen: set[str] = set()
    if current_conversation_id:
        targets.append((current_conversation_id, False))
        seen.add(current_conversation_id)

    if args.mode in ("ready", "merging", "clear"):
        for raw_id in args.extra_conversation_id:
            cleaned_id = raw_id.strip()
            if cleaned_id and cleaned_id not in seen:
                targets.append((cleaned_id, True))
                seen.add(cleaned_id)

    if not targets:
        return 0

    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for conversation_id, require_prefix in targets:
        try:
            status, title = sync_single_conversation(
                opener=opener,
                address=address,
                csrf_token=csrf_token,
                conversation_id=conversation_id,
                mode=args.mode,
                fallback=args.fallback if not require_prefix else "",
                require_existing_prefix=require_prefix,
                timeout_seconds=args.timeout,
                prefix=args.prefix,
            )
            if not args.quiet:
                print(f"conversation_id={conversation_id}")
                print(f"status={status}")
                print(f"title={title}")
        except (urllib.error.URLError, TimeoutError, OSError, ValueError, json.JSONDecodeError) as error:
            if not args.quiet:
                print(
                    f"Warning: failed to sync conversation title for {conversation_id}: {error}",
                    file=sys.stderr,
                )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
