#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

set -euo pipefail

# Manages local-only wt/<slug> Git branches and sibling worktrees for isolated agent tasks.
# Usage: scripts/wt.sh <create|list|ready-list|resolve-this|status|preflight-merge|merge-squash|rollback-main|cleanup|discard|gc|install-hooks|title> [args]

DEFAULT_BASE_REF="main"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=scripts/_shell_common.sh
source "${SCRIPT_DIR}/_shell_common.sh"
WT_TITLE_SCRIPT="${SCRIPT_DIR}/wt-title.py"
CARGO_GC_SCRIPT="${SCRIPT_DIR}/cargo-gc.py"
MANAGED_PRE_PUSH_MARKER="# STRATOMICON-MANAGED-PRE-PUSH-HOOK v1"

print_usage() {
    cat <<'EOF'
Usage: scripts/wt.sh <command> [options]

Commands:
  create <slug> [--base <ref>] [--prefix <WT|WTC>] [--state <analyze|draft|building|review|merging>]
                                        Create local wt/<slug> branch and sibling worktree from <ref> (default: main, state: analyze).
  list [--base <ref>] [--porcelain]     List active wt/* worktrees with ahead/behind and dirty status.
  ready-list [--base <ref>] [--slug <slug>] [--allow-current-merging] [--allow-campaign] [--porcelain]
                                        Classify wt/* worktrees as ready or skip for REVIEW-only merging.
  resolve-this                          Resolve the single active wt/* worktree bound to the current conversation (fail-closed).
  status <slug> [--base <ref>]          Show metadata, commits, and diff stat for wt/<slug>.
  preflight-merge <slug> [--base <ref>] [--require-review]
                                        Verify main and wt/<slug> satisfy merge safety preconditions (and REVIEW state when --require-review).
  merge-squash <slug> [--base <ref>]    Run preflight and squash-merge wt/<slug> into main (clean rollback on conflict).
  rollback-main [--base <ref>]          Restore primary checkout on <ref> back to clean HEAD (keeps ignored build/target).
  cleanup <slug> [--base <ref>] [--origin-only]
                                        Remove clean wt/<slug> worktree, delete local branch, and prune stale Cargo artifacts.
  discard <slug> [--force]              Remove wt/<slug> worktree and delete local branch without touching main.
  gc [--dry-run] [--min-age-hours <H>] [--keep <N>] [--quiet]
                                        Prune stale version-bumped Cargo workspace artifacts while preserving third-party caches.
  install-hooks [--force]               Install local pre-push hook blocking wt/* pushes and running full verify before push.
  title <analyze|draft|building|review|merging|merging-all|clear> [--prefix <WT|WTC>] [--slug <slug>] [--origin-only] [--title <text>] [--fallback <text>]
                                        Sync Antigravity conversation title (WT(C): ANALYZE|DRAFT|BUILDING|REVIEW|MERGING: / WT: ALL: MERGING: / base).

Environment:
  STRATOMICON_WT_DIR                    Override sibling worktree root (default: <parent>/<repo>-wt).
  STRATOMICON_WT_DISABLE_TITLE          Set to 1 to disable Antigravity conversation title updates.
  STRATOMICON_WT_DISABLE_GC             Set to 1 to skip automatic Cargo GC on cleanup.
  STRATOMICON_WT_DISABLE_HOOKS          Set to 1 to skip automatic pre-push hook installation on create.
EOF
}

count_ahead_behind() {
    local base_ref="$1"
    local branch="$2"
    local raw=""
    raw="$(git -C "$PRIMARY_ROOT" rev-list --left-right --count "${base_ref}...${branch}" | tr -d '\r')"
    # Left side is base_ref (behind), right side is branch (ahead).
    IFS=$'\t ' read -r AHEAD_BEHIND_BEHIND AHEAD_BEHIND_AHEAD <<<"$raw"
    AHEAD_BEHIND_BEHIND="${AHEAD_BEHIND_BEHIND:-0}"
    AHEAD_BEHIND_AHEAD="${AHEAD_BEHIND_AHEAD:-0}"
}

cleanup_git_squash_msg() {
    local squash_msg_path=""
    squash_msg_path="$(git -C "$PRIMARY_ROOT" rev-parse --git-path SQUASH_MSG 2>/dev/null | tr -d '\r' || true)"
    if [[ -n "$squash_msg_path" ]]; then
        if [[ "$squash_msg_path" != /* && ! "$squash_msg_path" =~ ^[A-Za-z]:[/\\] ]]; then
            squash_msg_path="${PRIMARY_ROOT}/${squash_msg_path}"
        fi
        rm -f -- "$squash_msg_path"
    fi
}

humanize_slug() {
    local spaced="${1//[-_.]/ }"
    if [[ -z "$spaced" ]]; then
        return 0
    fi
    printf '%s%s\n' "$(printf '%s' "${spaced:0:1}" | tr '[:lower:]' '[:upper:]')" "${spaced:1}"
}

record_branch_conversation_id() {
    local branch="$1"
    local conv_id="${ANTIGRAVITY_CONVERSATION_ID:-}"
    if [[ -z "$conv_id" || -z "${PRIMARY_ROOT:-}" ]] || ! branch_exists "$branch"; then
        return 0
    fi
    local existing
    while IFS= read -r existing; do
        existing="${existing%$'\r'}"
        if [[ "$existing" == "$conv_id" ]]; then
            return 0
        fi
    done < <(git -C "$PRIMARY_ROOT" config --get-all "branch.${branch}.antigravityConversationId" 2>/dev/null || true)
    git -C "$PRIMARY_ROOT" config --add "branch.${branch}.antigravityConversationId" "$conv_id" >/dev/null 2>&1 || true
}

read_branch_conversation_ids() {
    local branch="$1"
    if [[ -z "${PRIMARY_ROOT:-}" ]] || ! branch_exists "$branch"; then
        return 0
    fi
    local line
    while IFS= read -r line; do
        line="${line%$'\r'}"
        if [[ -n "$line" ]]; then
            printf '%s\n' "$line"
        fi
    done < <(git -C "$PRIMARY_ROOT" config --get-all "branch.${branch}.antigravityConversationId" 2>/dev/null || true)
}

validate_title_prefix() {
    case "$1" in
        WT|WTC)
            printf '%s\n' "$1"
            ;;
        *)
            die "Unknown title prefix '$1'. Expected WT or WTC."
            ;;
    esac
}

validate_create_title_state() {
    case "$1" in
        analyze|draft|building|review|merging)
            printf '%s\n' "$1"
            ;;
        *)
            die "Unknown create title state '$1'. Expected analyze, draft, building, review, or merging."
            ;;
    esac
}

title_api_enabled() {
    case "${STRATOMICON_WT_DISABLE_TITLE:-}" in
        1|true|TRUE|yes|YES|on|ON)
            return 1
            ;;
    esac
    [[ -n "${ANTIGRAVITY_LS_ADDRESS:-}" && -f "$WT_TITLE_SCRIPT" ]]
}

sync_conversation_title() {
    local mode="$1"
    local fallback="$2"
    local quiet="$3"
    local prefix="$4"
    local skip_current="$5"
    local title_override="$6"
    shift 6
    if ! title_api_enabled; then
        return 0
    fi
    if [[ "$skip_current" == "true" && $# -eq 0 ]]; then
        return 0
    fi
    resolve_python_cmd || return 0
    local script_path
    script_path="$(to_native_path "$WT_TITLE_SCRIPT")"
    local args=("$script_path" "$mode")
    if [[ -n "$prefix" ]]; then
        args+=(--prefix "$prefix")
    fi
    if [[ -n "$title_override" ]]; then
        args+=(--title "$title_override")
    fi
    if [[ -n "$fallback" ]]; then
        args+=(--fallback "$fallback")
    fi
    if [[ "$quiet" == "true" ]]; then
        args+=(--quiet)
    fi
    if [[ "$skip_current" == "true" ]]; then
        args+=(--skip-current)
    fi
    local extra_id
    for extra_id in "$@"; do
        if [[ -n "$extra_id" ]]; then
            args+=(--extra-conversation-id "$extra_id")
        fi
    done
    "${PYTHON_CMD[@]}" "${args[@]}" || true
}

die() {
    echo "Error: $*" >&2
    exit 1
}

init_repo_context() {
    if ! command -v git >/dev/null 2>&1; then
        die "git is required."
    fi
    if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        die "Must run inside a Git repository."
    fi

    PRIMARY_ROOT=""
    local line
    while IFS= read -r line; do
        line="${line%$'\r'}"
        if [[ "$line" == worktree\ * ]]; then
            PRIMARY_ROOT="${line#worktree }"
            break
        fi
    done < <(git worktree list --porcelain)

    if [[ -z "$PRIMARY_ROOT" || ! -d "$PRIMARY_ROOT" ]]; then
        die "Unable to resolve primary Git worktree root."
    fi

    local repo_name parent_dir
    repo_name="$(basename "$PRIMARY_ROOT")"
    parent_dir="$(dirname "$PRIMARY_ROOT")"
    WT_BASE_DIR="${STRATOMICON_WT_DIR:-${parent_dir}/${repo_name}-wt}"
    if [[ "$WT_BASE_DIR" != /* && ! "$WT_BASE_DIR" =~ ^[A-Za-z]:[/\\] ]]; then
        WT_BASE_DIR="$(pwd -P)/${WT_BASE_DIR#./}"
    fi
    WT_BASE_DIR="${WT_BASE_DIR%/}"
    CARGO_CACHE_DIR="${WT_BASE_DIR}/.target"
}

normalize_slug() {
    local raw="${1:-}"
    if [[ "$raw" == wt/* ]]; then
        raw="${raw#wt/}"
    fi
    if [[ -z "$raw" ]]; then
        die "Worktree slug must not be empty."
    fi
    if ((${#raw} > 64)); then
        die "Worktree slug exceeds 64 characters: '$raw'."
    fi
    if [[ ! "$raw" =~ ^[a-z0-9][a-z0-9._-]*$ ]]; then
        die "Invalid slug '$raw'. Use lowercase [a-z0-9._-] starting with an alphanumeric character (only wt/<slug> branches are managed)."
    fi
    if [[ "$raw" == *..* || "$raw" == *. || "$raw" == *.lock ]]; then
        die "Invalid Git branch slug: '$raw'."
    fi
    printf '%s\n' "$raw"
}

branch_exists() {
    local branch="$1"
    git -C "$PRIMARY_ROOT" show-ref --verify --quiet "refs/heads/${branch}"
}

branch_has_upstream() {
    local branch="$1"
    if git -C "$PRIMARY_ROOT" rev-parse --abbrev-ref "${branch}@{upstream}" >/dev/null 2>&1; then
        return 0
    fi
    local remote_cfg merge_cfg
    remote_cfg="$(git -C "$PRIMARY_ROOT" config --get "branch.${branch}.remote" 2>/dev/null || true)"
    merge_cfg="$(git -C "$PRIMARY_ROOT" config --get "branch.${branch}.merge" 2>/dev/null || true)"
    [[ -n "$remote_cfg" || -n "$merge_cfg" ]]
}

worktree_rebase_branch_ref() {
    local wt_path="$1"
    if [[ ! -d "$wt_path" ]]; then
        return 1
    fi
    local git_dir
    git_dir="$(git -C "$wt_path" rev-parse --git-dir 2>/dev/null || true)"
    git_dir="${git_dir%$'\r'}"
    if [[ -z "$git_dir" ]]; then
        return 1
    fi
    if [[ "$git_dir" != /* && ! "$git_dir" =~ ^[A-Za-z]:[/\\] ]]; then
        git_dir="${wt_path}/${git_dir}"
    fi
    local head_name_file=""
    if [[ -f "${git_dir}/rebase-merge/head-name" ]]; then
        head_name_file="${git_dir}/rebase-merge/head-name"
    elif [[ -f "${git_dir}/rebase-apply/head-name" ]]; then
        head_name_file="${git_dir}/rebase-apply/head-name"
    fi
    if [[ -n "$head_name_file" ]]; then
        tr -d '\r\n' < "$head_name_file"
        printf '\n'
        return 0
    fi
    return 1
}

guard_not_inside_worktree() {
    local wt_path="$1"
    local current_cwd
    current_cwd="$(pwd -P)"
    local normalized_wt="${wt_path%/}"
    if [[ -d "$wt_path" ]]; then
        normalized_wt="$(cd "$wt_path" && pwd -P)"
    fi
    if [[ "$current_cwd" == "$normalized_wt" || "$current_cwd" == "${normalized_wt}/"* ]]; then
        die "Current working directory '$current_cwd' is inside worktree '$normalized_wt'. Change to '$PRIMARY_ROOT' first."
    fi
}

find_worktree_for_branch() {
    local branch="$1"
    local target_ref="refs/heads/${branch}"
    local expected_path=""
    if [[ "$branch" == wt/* ]]; then
        expected_path="${WT_BASE_DIR}/${branch#wt/}"
    fi
    local current_path=""
    local current_branch=""
    local fallback_match=""
    local line
    while IFS= read -r line; do
        line="${line%$'\r'}"
        if [[ -z "$line" ]]; then
            if [[ -n "$current_path" ]]; then
                if [[ "$current_branch" == "$target_ref" ]]; then
                    printf '%s\n' "$current_path"
                    return 0
                fi
                if [[ -z "$current_branch" && "$current_path" != "$PRIMARY_ROOT" ]]; then
                    local rebase_ref=""
                    rebase_ref="$(worktree_rebase_branch_ref "$current_path" || true)"
                    if [[ "$rebase_ref" == "$target_ref" ]]; then
                        printf '%s\n' "$current_path"
                        return 0
                    fi
                    if [[ -n "$expected_path" && "$current_path" == "$expected_path" ]]; then
                        fallback_match="$current_path"
                    fi
                fi
            fi
            current_path=""
            current_branch=""
            continue
        fi
        case "$line" in
            worktree\ *)
                current_path="${line#worktree }"
                ;;
            branch\ *)
                current_branch="${line#branch }"
                ;;
        esac
    done < <(git -C "$PRIMARY_ROOT" worktree list --porcelain; printf '\n')
    if [[ -n "$fallback_match" ]]; then
        printf '%s\n' "$fallback_match"
        return 0
    fi
    return 1
}

is_dir_dirty() {
    local dir="$1"
    local status_out
    status_out="$(git -C "$dir" status --porcelain)"
    [[ -n "$status_out" ]]
}

require_base_commit() {
    local base_ref="$1"
    if ! git -C "$PRIMARY_ROOT" rev-parse --verify "${base_ref}^{commit}" >/dev/null 2>&1; then
        die "Base ref '$base_ref' does not resolve to a commit."
    fi
}

cmd_create() {
    if (($# < 1)); then
        die "Missing <slug>. Usage: scripts/wt.sh create <slug> [--base <ref>] [--prefix <WT|WTC>] [--state <analyze|draft|building|review|merging>]"
    fi
    local raw_slug="$1"
    shift
    local base_ref="$DEFAULT_BASE_REF"
    local prefix=""
    local initial_state="analyze"
    while (($# > 0)); do
        case "$1" in
            --base)
                shift
                (($# > 0)) || die "Missing value for --base."
                base_ref="$1"
                ;;
            --prefix)
                shift
                (($# > 0)) || die "Missing value for --prefix."
                prefix="$(validate_title_prefix "$1")"
                ;;
            --state)
                shift
                (($# > 0)) || die "Missing value for --state."
                initial_state="$(validate_create_title_state "$1")"
                ;;
            *)
                die "Unknown option for create: $1"
                ;;
        esac
        shift
    done

    local slug branch wt_path base_commit
    slug="$(normalize_slug "$raw_slug")"
    case "$slug" in
        all|list|discard|this)
            die "Reserved slug '$slug' cannot be created because it conflicts with /wt-merge subcommands."
            ;;
    esac
    branch="wt/${slug}"
    wt_path="${WT_BASE_DIR}/${slug}"

    require_base_commit "$base_ref"
    if branch_exists "$branch"; then
        die "Local branch '$branch' already exists."
    fi
    if [[ -e "$wt_path" ]]; then
        die "Worktree directory already exists: $wt_path"
    fi

    mkdir -p "$WT_BASE_DIR" "$CARGO_CACHE_DIR"
    if [[ ! -e "${CARGO_CACHE_DIR}/CACHEDIR.TAG" ]]; then
        printf 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by Stratomicon wt.sh.\n' > "${CARGO_CACHE_DIR}/CACHEDIR.TAG"
    fi
    git -C "$PRIMARY_ROOT" worktree add --no-track -b "$branch" "$wt_path" "$base_ref" >&2

    local cargo_lock_seeded="no"
    if [[ -f "${PRIMARY_ROOT}/Cargo.lock" && ! -e "${wt_path}/Cargo.lock" ]]; then
        cp "${PRIMARY_ROOT}/Cargo.lock" "${wt_path}/Cargo.lock"
        cargo_lock_seeded="yes"
    fi
    shopt -s nullglob
    local wasm_lock rel_wasm_lock target_wasm_lock
    for wasm_lock in "${PRIMARY_ROOT}"/plugins/core/*/wasm/Cargo.lock; do
        rel_wasm_lock="${wasm_lock#"${PRIMARY_ROOT}/"}"
        target_wasm_lock="${wt_path}/${rel_wasm_lock}"
        if [[ -d "$(dirname "$target_wasm_lock")" && ! -e "$target_wasm_lock" ]]; then
            cp "$wasm_lock" "$target_wasm_lock"
            cargo_lock_seeded="yes"
        fi
    done
    shopt -u nullglob

    base_commit="$(git -C "$PRIMARY_ROOT" rev-parse --short "${base_ref}^{commit}" | tr -d '\r')"
    record_branch_conversation_id "$branch"
    ensure_managed_pre_push_hook "true"
    sync_conversation_title "$initial_state" "$(humanize_slug "$slug")" "true" "$prefix" "false" ""

    cat <<EOF
slug=${slug}
branch=${branch}
base_ref=${base_ref}
base_commit=${base_commit}
worktree=${wt_path}
cargo_target_dir=${CARGO_CACHE_DIR}
cargo_lock_seeded=${cargo_lock_seeded}
EOF
}

cmd_list() {
    local base_ref="$DEFAULT_BASE_REF"
    local porcelain=false
    while (($# > 0)); do
        case "$1" in
            --base)
                shift
                (($# > 0)) || die "Missing value for --base."
                base_ref="$1"
                ;;
            --porcelain)
                porcelain=true
                ;;
            *)
                die "Unknown option for list: $1"
                ;;
        esac
        shift
    done

    require_base_commit "$base_ref"

    declare -A head_info_by_branch=()
    local ref_branch="" ref_sha="" ref_subj=""
    while IFS=$'\t' read -r ref_branch ref_sha ref_subj; do
        ref_branch="${ref_branch%$'\r'}"
        ref_sha="${ref_sha%$'\r'}"
        ref_subj="${ref_subj%$'\r'}"
        [[ -n "$ref_branch" ]] && head_info_by_branch["$ref_branch"]="${ref_sha} ${ref_subj}"
    done < <(git -C "$PRIMARY_ROOT" for-each-ref --format=$'%(refname:short)\t%(objectname:short)\t%(subject)' refs/heads/wt/ 2>/dev/null || true)

    local current_path="" current_branch="" line
    local found=0
    local rows=()

    while IFS= read -r line; do
        line="${line%$'\r'}"
        if [[ -z "$line" ]]; then
            local is_rebasing=false
            if [[ -z "$current_branch" && -n "$current_path" && "$current_path" != "$PRIMARY_ROOT" ]]; then
                local rebase_ref=""
                rebase_ref="$(worktree_rebase_branch_ref "$current_path" || true)"
                if [[ "$rebase_ref" == refs/heads/wt/* ]]; then
                    current_branch="$rebase_ref"
                    is_rebasing=true
                fi
            fi
            if [[ "$current_branch" == refs/heads/wt/* && -n "$current_path" ]]; then
                local branch="${current_branch#refs/heads/}"
                local slug="${branch#wt/}"
                local ahead behind dirty_state head_info
                count_ahead_behind "$base_ref" "$branch"
                ahead="$AHEAD_BEHIND_AHEAD"
                behind="$AHEAD_BEHIND_BEHIND"
                if [[ "$is_rebasing" == "true" ]]; then
                    dirty_state="rebasing"
                elif [[ -d "$current_path" ]] && is_dir_dirty "$current_path"; then
                    dirty_state="dirty"
                elif [[ ! -d "$current_path" ]]; then
                    dirty_state="missing"
                else
                    dirty_state="clean"
                fi
                head_info="${head_info_by_branch[$branch]:-}"
                if [[ -z "$head_info" ]]; then
                    head_info="$(git -C "$PRIMARY_ROOT" log -n 1 --format='%h %s' "$branch" | tr -d '\r')"
                fi
                rows+=("${slug}"$'\t'"${branch}"$'\t'"${current_path}"$'\t'"${ahead}"$'\t'"${behind}"$'\t'"${dirty_state}"$'\t'"${head_info}")
                found=$((found + 1))
            fi
            current_path=""
            current_branch=""
            continue
        fi
        case "$line" in
            worktree\ *)
                current_path="${line#worktree }"
                ;;
            branch\ *)
                current_branch="${line#branch }"
                ;;
        esac
    done < <(git -C "$PRIMARY_ROOT" worktree list --porcelain; printf '\n')

    if ((found == 0)); then
        if [[ "$porcelain" == "false" ]]; then
            echo "No active wt/* worktrees."
        fi
        return 0
    fi

    if [[ "$porcelain" == "true" ]]; then
        local row
        for row in "${rows[@]}"; do
            printf '%s\n' "$row"
        done
        return 0
    fi

    printf '%-24s %-7s %-7s %-8s %s\n' "SLUG" "AHEAD" "BEHIND" "STATE" "WORKTREE"
    local row slug branch path ahead behind state head_info
    for row in "${rows[@]}"; do
        IFS=$'\t' read -r slug branch path ahead behind state head_info <<<"$row"
        printf '%-24s %-7s %-7s %-8s %s (%s)\n' "$slug" "$ahead" "$behind" "$state" "$path" "$head_info"
    done
}

cmd_ready_list() {
    local base_ref="$DEFAULT_BASE_REF"
    local raw_slug=""
    local porcelain=false
    local allow_current_merging=false
    local allow_campaign=false
    while (($# > 0)); do
        case "$1" in
            --base)
                shift
                (($# > 0)) || die "Missing value for --base."
                base_ref="$1"
                ;;
            --slug)
                shift
                (($# > 0)) || die "Missing value for --slug."
                raw_slug="$1"
                ;;
            --allow-current-merging)
                allow_current_merging=true
                ;;
            --allow-campaign)
                allow_campaign=true
                ;;
            --porcelain)
                porcelain=true
                ;;
            *)
                die "Unknown option for ready-list: $1"
                ;;
        esac
        shift
    done

    require_base_commit "$base_ref"
    local filter_slug=""
    if [[ -n "$raw_slug" ]]; then
        filter_slug="$(normalize_slug "$raw_slug")"
    fi

    [[ -f "$WT_TITLE_SCRIPT" ]] || die "Missing title script: $WT_TITLE_SCRIPT"
    resolve_python_cmd || die "Python 3.11+ is required for ready-list."

    declare -A tip_epoch_by_branch=()
    declare -A upstream_by_branch=()
    declare -A conv_ids_by_branch=()
    local ref_scope="refs/heads/wt/"
    [[ -n "$filter_slug" ]] && ref_scope="refs/heads/wt/${filter_slug}"
    local ref_branch="" ref_epoch="" ref_upstream=""
    while IFS=$'\t' read -r ref_branch ref_epoch ref_upstream; do
        ref_branch="${ref_branch%$'\r'}"
        ref_epoch="${ref_epoch%$'\r'}"
        ref_upstream="${ref_upstream%$'\r'}"
        [[ -z "$ref_branch" ]] && continue
        tip_epoch_by_branch["$ref_branch"]="$ref_epoch"
        if [[ -n "$ref_upstream" ]]; then
            upstream_by_branch["$ref_branch"]="yes"
        fi
    done < <(git -C "$PRIMARY_ROOT" for-each-ref --format=$'%(refname:short)\t%(committerdate:unix)\t%(upstream:short)' "$ref_scope" 2>/dev/null || true)

    local cfg_line="" cfg_key="" cfg_val="" cfg_rest="" cfg_prop="" cfg_branch=""
    while IFS= read -r cfg_line; do
        cfg_line="${cfg_line%$'\r'}"
        [[ -z "$cfg_line" ]] && continue
        cfg_key="${cfg_line%% *}"
        if [[ "$cfg_line" == *" "* ]]; then
            cfg_val="${cfg_line#* }"
        else
            cfg_val=""
        fi
        [[ "$cfg_key" == branch.wt/*.* ]] || continue
        cfg_rest="${cfg_key#branch.}"
        cfg_prop="${cfg_rest##*.}"
        cfg_branch="${cfg_rest%.*}"
        case "${cfg_prop,,}" in
            remote|merge)
                [[ -n "$cfg_val" ]] && upstream_by_branch["$cfg_branch"]="yes"
                ;;
            antigravityconversationid)
                if [[ -n "$cfg_val" ]]; then
                    if [[ -n "${conv_ids_by_branch[$cfg_branch]:-}" ]]; then
                        conv_ids_by_branch["$cfg_branch"]="${conv_ids_by_branch[$cfg_branch]},${cfg_val}"
                    else
                        conv_ids_by_branch["$cfg_branch"]="$cfg_val"
                    fi
                fi
                ;;
        esac
    done < <(git -C "$PRIMARY_ROOT" config --get-regexp '^branch\.wt/.*\.(remote|merge|[Aa]ntigravity[Cc]onversation[Ii]d)$' 2>/dev/null || true)

    local current_path="" current_branch="" line
    local found=0
    local queue_input=""

    while IFS= read -r line; do
        line="${line%$'\r'}"
        if [[ -z "$line" ]]; then
            local is_rebasing=false
            if [[ -z "$current_branch" && -n "$current_path" && "$current_path" != "$PRIMARY_ROOT" ]]; then
                local rebase_ref=""
                rebase_ref="$(worktree_rebase_branch_ref "$current_path" || true)"
                if [[ "$rebase_ref" == refs/heads/wt/* ]]; then
                    current_branch="$rebase_ref"
                    is_rebasing=true
                fi
            fi
            if [[ "$current_branch" == refs/heads/wt/* && -n "$current_path" ]]; then
                local branch="${current_branch#refs/heads/}"
                local slug="${branch#wt/}"
                if [[ -z "$filter_slug" || "$slug" == "$filter_slug" ]]; then
                    local ahead behind dirty_state upstream_state tip_epoch conv_csv
                    count_ahead_behind "$base_ref" "$branch"
                    ahead="$AHEAD_BEHIND_AHEAD"
                    behind="$AHEAD_BEHIND_BEHIND"
                    if [[ "$current_path" == "$PRIMARY_ROOT" ]]; then
                        dirty_state="primary_root"
                    elif [[ "$is_rebasing" == "true" ]]; then
                        dirty_state="rebasing"
                    elif [[ -d "$current_path" ]] && is_dir_dirty "$current_path"; then
                        dirty_state="dirty"
                    elif [[ ! -d "$current_path" ]]; then
                        dirty_state="missing"
                    else
                        dirty_state="clean"
                    fi
                    upstream_state="${upstream_by_branch[$branch]:-no}"
                    tip_epoch="${tip_epoch_by_branch[$branch]:-}"
                    if [[ -z "$tip_epoch" ]]; then
                        tip_epoch="$(git -C "$PRIMARY_ROOT" log -n 1 --format=%ct "$branch" | tr -d '\r')"
                    fi
                    conv_csv="${conv_ids_by_branch[$branch]:-}"
                    queue_input+="${slug}"$'\t'"${branch}"$'\t'"${current_path}"$'\t'"${ahead}"$'\t'"${behind}"$'\t'"${dirty_state}"$'\t'"${upstream_state}"$'\t'"${tip_epoch}"$'\t'"${conv_csv}"$'\n'
                    found=$((found + 1))
                fi
            fi
            current_path=""
            current_branch=""
            continue
        fi
        case "$line" in
            worktree\ *)
                current_path="${line#worktree }"
                ;;
            branch\ *)
                current_branch="${line#branch }"
                ;;
        esac
    done < <(git -C "$PRIMARY_ROOT" worktree list --porcelain; printf '\n')

    if [[ -n "$filter_slug" && "$found" -eq 0 ]]; then
        die "No active worktree registered for 'wt/${filter_slug}'."
    fi

    local script_path
    script_path="$(to_native_path "$WT_TITLE_SCRIPT")"
    local py_args=("$script_path" ready-queue)
    [[ "$porcelain" == "true" ]] && py_args+=(--porcelain)
    [[ "$allow_current_merging" == "true" ]] && py_args+=(--allow-current-merging)
    [[ "$allow_campaign" == "true" ]] && py_args+=(--allow-campaign)
    printf '%s' "$queue_input" | "${PYTHON_CMD[@]}" "${py_args[@]}"
}

cmd_resolve_this() {
    if (($# > 0)); then
        die "Unknown option for resolve-this: $1"
    fi

    local conv_id="${ANTIGRAVITY_CONVERSATION_ID:-}"
    if [[ -z "$conv_id" ]]; then
        die "ANTIGRAVITY_CONVERSATION_ID is not set; cannot resolve current conversation worktree."
    fi

    declare -A bound_branches=()
    local cfg_line="" cfg_key="" cfg_val="" cfg_rest="" cfg_branch=""
    while IFS= read -r cfg_line; do
        cfg_line="${cfg_line%$'\r'}"
        [[ -z "$cfg_line" ]] && continue
        cfg_key="${cfg_line%% *}"
        if [[ "$cfg_line" == *" "* ]]; then
            cfg_val="${cfg_line#* }"
        else
            cfg_val=""
        fi
        [[ "$cfg_key" == branch.wt/*.* ]] || continue
        if [[ "$cfg_val" == "$conv_id" ]]; then
            cfg_rest="${cfg_key#branch.}"
            cfg_branch="${cfg_rest%.*}"
            bound_branches["$cfg_branch"]="yes"
        fi
    done < <(git -C "$PRIMARY_ROOT" config --get-regexp '^branch\.wt/.*\.[Aa]ntigravity[Cc]onversation[Ii]d$' 2>/dev/null || true)

    declare -A seen_branches=()
    local matched_slugs=()
    local matched_paths=()
    local current_path="" current_branch="" line=""

    while IFS= read -r line; do
        line="${line%$'\r'}"
        if [[ -z "$line" ]]; then
            if [[ -z "$current_branch" && -n "$current_path" && "$current_path" != "$PRIMARY_ROOT" ]]; then
                local rebase_ref=""
                rebase_ref="$(worktree_rebase_branch_ref "$current_path" || true)"
                if [[ "$rebase_ref" == refs/heads/wt/* ]]; then
                    current_branch="$rebase_ref"
                fi
            fi
            if [[ "$current_branch" == refs/heads/wt/* && -n "$current_path" && "$current_path" != "$PRIMARY_ROOT" ]]; then
                local branch="${current_branch#refs/heads/}"
                if [[ -n "${bound_branches[$branch]:-}" && -z "${seen_branches[$branch]:-}" ]]; then
                    seen_branches["$branch"]="yes"
                    matched_slugs+=("${branch#wt/}")
                    matched_paths+=("$current_path")
                fi
            fi
            current_path=""
            current_branch=""
            continue
        fi
        case "$line" in
            worktree\ *)
                current_path="${line#worktree }"
                ;;
            branch\ *)
                current_branch="${line#branch }"
                ;;
        esac
    done < <(git -C "$PRIMARY_ROOT" worktree list --porcelain; printf '\n')

    local match_count="${#matched_slugs[@]}"
    if ((match_count == 0)); then
        die "No active wt/* worktree is bound to current conversation (${conv_id})."
    fi
    if ((match_count > 1)); then
        local sorted_slugs="" slug_item=""
        while IFS= read -r slug_item; do
            slug_item="${slug_item%$'\r'}"
            [[ -z "$slug_item" ]] && continue
            if [[ -n "$sorted_slugs" ]]; then
                sorted_slugs="${sorted_slugs}, ${slug_item}"
            else
                sorted_slugs="$slug_item"
            fi
        done < <(printf '%s\n' "${matched_slugs[@]}" | LC_ALL=C sort)
        die "Ambiguous current conversation (${conv_id}): multiple active wt/* worktrees match (${sorted_slugs}). Specify an explicit <slug>."
    fi

    cat <<EOF
slug=${matched_slugs[0]}
branch=wt/${matched_slugs[0]}
worktree=${matched_paths[0]}
conversation_id=${conv_id}
EOF
}

cmd_status() {
    if (($# < 1)); then
        die "Missing <slug>. Usage: scripts/wt.sh status <slug> [--base <ref>]"
    fi
    local raw_slug="$1"
    shift
    local base_ref="$DEFAULT_BASE_REF"
    while (($# > 0)); do
        case "$1" in
            --base)
                shift
                (($# > 0)) || die "Missing value for --base."
                base_ref="$1"
                ;;
            *)
                die "Unknown option for status: $1"
                ;;
        esac
        shift
    done

    local slug branch wt_path
    slug="$(normalize_slug "$raw_slug")"
    branch="wt/${slug}"
    require_base_commit "$base_ref"

    branch_exists "$branch" || die "Local branch '$branch' does not exist."
    wt_path="$(find_worktree_for_branch "$branch" || true)"
    [[ -n "$wt_path" && -d "$wt_path" ]] || die "No active worktree directory registered for '$branch'."

    local ahead behind wt_dirty primary_branch primary_dirty upstream_state base_commit
    count_ahead_behind "$base_ref" "$branch"
    ahead="$AHEAD_BEHIND_AHEAD"
    behind="$AHEAD_BEHIND_BEHIND"
    base_commit="$(git -C "$PRIMARY_ROOT" merge-base "$base_ref" "$branch" | cut -c1-12 | tr -d '\r')"
    if is_dir_dirty "$wt_path"; then
        wt_dirty="dirty"
    else
        wt_dirty="clean"
    fi
    primary_branch="$(git -C "$PRIMARY_ROOT" symbolic-ref --quiet --short HEAD 2>/dev/null | tr -d '\r' || echo "DETACHED")"
    if is_dir_dirty "$PRIMARY_ROOT"; then
        primary_dirty="dirty"
    else
        primary_dirty="clean"
    fi
    if branch_has_upstream "$branch"; then
        upstream_state="yes"
    else
        upstream_state="no"
    fi

    cat <<EOF
slug=${slug}
branch=${branch}
worktree=${wt_path}
cargo_target_dir=${CARGO_CACHE_DIR}
base_ref=${base_ref}
base_commit=${base_commit}
ahead=${ahead}
behind=${behind}
worktree_dirty=${wt_dirty}
primary_branch=${primary_branch}
primary_dirty=${primary_dirty}
has_upstream=${upstream_state}
EOF

    if ((ahead > 0)); then
        echo ""
        echo "Commits (${base_ref}..${branch}):"
        git -C "$PRIMARY_ROOT" log --oneline "${base_ref}..${branch}"
        echo ""
        echo "Diff stat (${base_ref}...${branch}):"
        git -C "$PRIMARY_ROOT" diff --stat "${base_ref}...${branch}"
    fi
}

verify_merge_preflight() {
    local slug="$1"
    local base_ref="$2"
    local branch="wt/${slug}"

    require_base_commit "$base_ref"

    local primary_branch
    primary_branch="$(git -C "$PRIMARY_ROOT" symbolic-ref --quiet --short HEAD 2>/dev/null | tr -d '\r' || true)"
    if [[ "$primary_branch" != "$base_ref" ]]; then
        die "Primary checkout must be on '$base_ref' (currently '${primary_branch:-DETACHED}')."
    fi

    if is_dir_dirty "$PRIMARY_ROOT"; then
        die "Primary checkout '$PRIMARY_ROOT' has uncommitted changes. Commit or stash before merging."
    fi

    if ! branch_exists "$branch"; then
        die "Local branch '$branch' does not exist."
    fi

    if branch_has_upstream "$branch"; then
        die "Temporary branch '$branch' has an upstream tracking configuration. Refusing to merge non-local temp branch."
    fi

    local wt_path
    wt_path="$(find_worktree_for_branch "$branch" || true)"
    if [[ -z "$wt_path" || ! -d "$wt_path" ]]; then
        die "No active worktree registered for '$branch'."
    fi
    if [[ "$wt_path" == "$PRIMARY_ROOT" ]]; then
        die "Refusing to operate on '$branch' checked out in primary root."
    fi

    if is_dir_dirty "$wt_path"; then
        echo "Uncommitted changes inside worktree '$wt_path':" >&2
        git -C "$wt_path" status --short >&2
        die "Worktree '$wt_path' must be clean before merging."
    fi

    local ahead behind
    count_ahead_behind "$base_ref" "$branch"
    ahead="$AHEAD_BEHIND_AHEAD"
    behind="$AHEAD_BEHIND_BEHIND"
    if ((ahead == 0)); then
        die "Branch '$branch' has 0 commits ahead of '$base_ref'. Nothing to merge."
    fi

    PREFLIGHT_WT_PATH="$wt_path"
    PREFLIGHT_AHEAD="$ahead"
    PREFLIGHT_BEHIND="$behind"
}

cmd_preflight_merge() {
    if (($# < 1)); then
        die "Missing <slug>. Usage: scripts/wt.sh preflight-merge <slug> [--base <ref>] [--require-review]"
    fi
    local raw_slug="$1"
    shift
    local base_ref="$DEFAULT_BASE_REF"
    local require_review=false
    while (($# > 0)); do
        case "$1" in
            --base)
                shift
                (($# > 0)) || die "Missing value for --base."
                base_ref="$1"
                ;;
            --require-review)
                require_review=true
                ;;
            *)
                die "Unknown option for preflight-merge: $1"
                ;;
        esac
        shift
    done

    local slug
    slug="$(normalize_slug "$raw_slug")"
    verify_merge_preflight "$slug" "$base_ref"

    if [[ "$require_review" == "true" ]] && title_api_enabled; then
        local ready_row="" status="" reason="" conv_title=""
        local _f2="" _f3="" _f4="" _f5="" _f6="" _f7="" _f8="" _f9=""
        ready_row="$(cmd_ready_list --base "$base_ref" --slug "$slug" --allow-campaign --porcelain)"
        ready_row="${ready_row%$'\r'}"
        IFS=$'\t' read -r status reason _f2 _f3 _f4 _f5 _f6 _f7 _f8 _f9 conv_title <<<"$ready_row"
        if [[ "$status" != "ready" ]]; then
            local title_hint=""
            if [[ -n "$conv_title" ]]; then
                title_hint=", title: '${conv_title}'"
            fi
            die "Cannot merge 'wt/${slug}': worktree must be in REVIEW state (reason: ${reason:-unknown}${title_hint})."
        fi
    fi

    cat <<EOF
slug=${slug}
branch=wt/${slug}
base_ref=${base_ref}
worktree=${PREFLIGHT_WT_PATH}
ahead=${PREFLIGHT_AHEAD}
behind=${PREFLIGHT_BEHIND}
EOF
}

cmd_merge_squash() {
    if (($# < 1)); then
        die "Missing <slug>. Usage: scripts/wt.sh merge-squash <slug> [--base <ref>]"
    fi
    local raw_slug="$1"
    shift
    local base_ref="$DEFAULT_BASE_REF"
    while (($# > 0)); do
        case "$1" in
            --base)
                shift
                (($# > 0)) || die "Missing value for --base."
                base_ref="$1"
                ;;
            *)
                die "Unknown option for merge-squash: $1"
                ;;
        esac
        shift
    done

    local slug branch
    slug="$(normalize_slug "$raw_slug")"
    branch="wt/${slug}"
    verify_merge_preflight "$slug" "$base_ref"

    local merge_out
    if ! merge_out="$(git -C "$PRIMARY_ROOT" merge --squash "$branch" 2>&1)"; then
        local conflicts
        conflicts="$(git -C "$PRIMARY_ROOT" diff --name-only --diff-filter=U || true)"
        git -C "$PRIMARY_ROOT" reset --merge >/dev/null 2>&1 || git -C "$PRIMARY_ROOT" reset --hard HEAD >/dev/null 2>&1
        git -C "$PRIMARY_ROOT" clean -fd >/dev/null 2>&1
        cleanup_git_squash_msg
        echo "Squash merge of '$branch' into '$base_ref' conflicted; restored '$base_ref' cleanly." >&2
        if [[ -n "$conflicts" ]]; then
            echo "Conflicting files:" >&2
            printf '%s\n' "$conflicts" >&2
        else
            printf '%s\n' "$merge_out" >&2
        fi
        echo "Resolve conflicts inside '$PREFLIGHT_WT_PATH' via: git -C \"$PREFLIGHT_WT_PATH\" rebase \"$base_ref\"" >&2
        exit 1
    fi

    if git -C "$PRIMARY_ROOT" diff --cached --quiet; then
        echo "Notice: squashed diff for '$branch' is empty; no file changes staged on '$base_ref'."
        return 0
    fi

    echo "Squash-merged '$branch' into '$base_ref' (staged, uncommitted)."
    git -C "$PRIMARY_ROOT" diff --cached --stat
}

cmd_rollback_main() {
    local base_ref="$DEFAULT_BASE_REF"
    while (($# > 0)); do
        case "$1" in
            --base)
                shift
                (($# > 0)) || die "Missing value for --base."
                base_ref="$1"
                ;;
            *)
                die "Unknown option for rollback-main: $1"
                ;;
        esac
        shift
    done

    local primary_branch
    primary_branch="$(git -C "$PRIMARY_ROOT" symbolic-ref --quiet --short HEAD 2>/dev/null | tr -d '\r' || true)"
    if [[ "$primary_branch" != "$base_ref" ]]; then
        die "Primary checkout must be on '$base_ref' before rollback (currently '${primary_branch:-DETACHED}')."
    fi

    git -C "$PRIMARY_ROOT" reset --hard HEAD >/dev/null
    git -C "$PRIMARY_ROOT" clean -fd >/dev/null
    cleanup_git_squash_msg
    local head_sha
    head_sha="$(git -C "$PRIMARY_ROOT" rev-parse --short HEAD | tr -d '\r')"
    echo "Rolled back '$base_ref' to clean HEAD (${head_sha})."
}

cmd_cleanup() {
    if (($# < 1)); then
        die "Missing <slug>. Usage: scripts/wt.sh cleanup <slug> [--base <ref>] [--origin-only]"
    fi
    local raw_slug="$1"
    shift
    local base_ref="$DEFAULT_BASE_REF"
    local origin_only=false
    while (($# > 0)); do
        case "$1" in
            --base)
                shift
                (($# > 0)) || die "Missing value for --base."
                base_ref="$1"
                ;;
            --origin-only)
                origin_only=true
                ;;
            *)
                die "Unknown option for cleanup: $1"
                ;;
        esac
        shift
    done

    local slug branch wt_path
    slug="$(normalize_slug "$raw_slug")"
    branch="wt/${slug}"

    local primary_branch
    primary_branch="$(git -C "$PRIMARY_ROOT" symbolic-ref --quiet --short HEAD 2>/dev/null | tr -d '\r' || true)"
    if [[ "$primary_branch" != "$base_ref" ]]; then
        die "Primary checkout must be on '$base_ref' for cleanup (currently '${primary_branch:-DETACHED}')."
    fi
    if is_dir_dirty "$PRIMARY_ROOT"; then
        die "Primary checkout '$PRIMARY_ROOT' is dirty. Commit or roll back before cleaning up '$branch'."
    fi

    branch_exists "$branch" || die "Local branch '$branch' does not exist."
    local recorded_ids=()
    local recorded_id
    while IFS= read -r recorded_id; do
        recorded_ids+=("$recorded_id")
    done < <(read_branch_conversation_ids "$branch")
    wt_path="$(find_worktree_for_branch "$branch" || true)"
    if [[ -n "$wt_path" ]]; then
        if [[ "$wt_path" == "$PRIMARY_ROOT" ]]; then
            die "Refusing to remove primary checkout root."
        fi
        if [[ -d "$wt_path" ]]; then
            guard_not_inside_worktree "$wt_path"
            if is_dir_dirty "$wt_path"; then
                die "Worktree '$wt_path' has uncommitted files. Use 'discard --force' if intentional."
            fi
            git -C "$PRIMARY_ROOT" worktree remove "$wt_path"
        fi
    fi

    git -C "$PRIMARY_ROOT" worktree prune
    git -C "$PRIMARY_ROOT" branch -D "$branch" >/dev/null
    sync_conversation_title "clear" "" "true" "" "$origin_only" "" ${recorded_ids[@]+"${recorded_ids[@]}"}
    run_auto_cargo_gc_after_cleanup
    echo "Removed worktree and deleted local branch '$branch' (preserved cache '$CARGO_CACHE_DIR')."
}

count_active_wt_worktrees() {
    local count=0
    local line=""
    while IFS= read -r line; do
        line="${line%$'\r'}"
        if [[ "$line" == "branch refs/heads/wt/"* ]]; then
            count=$((count + 1))
        fi
    done < <(git -C "$PRIMARY_ROOT" worktree list --porcelain 2>/dev/null || true)
    printf '%s\n' "$count"
}

run_auto_cargo_gc_after_cleanup() {
    case "${STRATOMICON_WT_DISABLE_GC:-}" in
        1|true|TRUE|yes|YES|on|ON)
            return 0
            ;;
    esac
    if [[ ! -f "$CARGO_GC_SCRIPT" ]]; then
        return 0
    fi
    resolve_python_cmd || return 0
    local active_count
    active_count="$(count_active_wt_worktrees)"
    local min_age="0"
    if ((active_count > 0)); then
        min_age="2"
    fi
    local gc_script_path
    gc_script_path="$(to_native_path "$CARGO_GC_SCRIPT")"
    local gc_args=("$gc_script_path" --quiet --min-age-hours "$min_age")
    local dir
    for dir in "${PRIMARY_ROOT}/build/cargo" "${PRIMARY_ROOT}/build/wasm" "${CARGO_CACHE_DIR}" "${CARGO_CACHE_DIR}-wasm"; do
        if [[ -d "$dir" ]]; then
            gc_args+=(--target-dir "$(to_native_path "$dir")")
        fi
    done
    "${PYTHON_CMD[@]}" "${gc_args[@]}" || true
}

ensure_managed_pre_push_hook() {
    local quiet="$1"
    local force="${2:-false}"
    case "${STRATOMICON_WT_DISABLE_HOOKS:-}" in
        1|true|TRUE|yes|YES|on|ON)
            return 0
            ;;
    esac
    local hook_path
    hook_path="$(git -C "$PRIMARY_ROOT" rev-parse --git-path hooks/pre-push 2>/dev/null | tr -d '\r' || true)"
    if [[ -z "$hook_path" ]]; then
        return 0
    fi
    if [[ "$hook_path" != /* && ! "$hook_path" =~ ^[A-Za-z]:[/\\] ]]; then
        hook_path="${PRIMARY_ROOT}/${hook_path}"
    fi

    if [[ -f "$hook_path" ]] && ! grep -Fq "$MANAGED_PRE_PUSH_MARKER" "$hook_path" 2>/dev/null; then
        if [[ "$force" != "true" ]]; then
            if [[ "$quiet" != "true" ]]; then
                die "Existing custom pre-push hook found at '$hook_path'. Re-run with --force to replace it."
            fi
            return 0
        fi
    fi

    local hook_dir tmp_hook
    hook_dir="$(dirname "$hook_path")"
    mkdir -p "$hook_dir"
    tmp_hook="$(mktemp "${hook_dir}/.pre-push-XXXXXX")"
    cat >"$tmp_hook" <<'EOF'
#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark
# STRATOMICON-MANAGED-PRE-PUSH-HOOK v1

set -euo pipefail

ZERO_SHA="0000000000000000000000000000000000000000"
has_non_delete_push=false

while IFS=' ' read -r local_ref local_sha remote_ref remote_sha; do
    local_ref="${local_ref%$'\r'}"
    local_sha="${local_sha%$'\r'}"
    remote_ref="${remote_ref%$'\r'}"
    remote_sha="${remote_sha%$'\r'}"
    [[ -z "${local_ref:-}" ]] && continue
    if [[ "$local_ref" == refs/heads/wt/* || "$remote_ref" == refs/heads/wt/* ]]; then
        echo "Error: Refusing to push local-only worktree branch '${local_ref}'." >&2
        exit 1
    fi
    if [[ "${local_sha:-}" != "$ZERO_SHA" ]]; then
        has_non_delete_push=true
    fi
done

if [[ "$has_non_delete_push" != "true" ]]; then
    exit 0
fi

if [[ "${STRATOMICON_SKIP_PRE_PUSH_VERIFY:-0}" == "1" ]]; then
    exit 0
fi

ROOT_DIR="$(git rev-parse --show-toplevel | tr -d '\r')"
if [[ -f "${ROOT_DIR}/scripts/verify.sh" ]]; then
    echo "pre-push: running full verification gate (scripts/verify.sh --push)..."
    cd "$ROOT_DIR"
    "${BASH:-bash}" scripts/verify.sh --push
fi
EOF
    if [[ -f "$hook_path" && -x "$hook_path" ]] && cmp -s "$tmp_hook" "$hook_path"; then
        rm -f -- "$tmp_hook"
    else
        if ! chmod +x "$tmp_hook" || ! mv -f -- "$tmp_hook" "$hook_path"; then
            rm -f -- "$tmp_hook"
            die "Failed to install managed pre-push hook at '${hook_path}'."
        fi
    fi
    if [[ "$quiet" != "true" ]]; then
        echo "Installed Stratomicon pre-push hook at '${hook_path}'."
    fi
}

cmd_gc() {
    local dry_run=false
    local quiet=false
    local min_age="0"
    local keep="1"
    while (($# > 0)); do
        case "$1" in
            --dry-run)
                dry_run=true
                ;;
            --quiet)
                quiet=true
                ;;
            --min-age-hours)
                shift
                (($# > 0)) || die "Missing value for --min-age-hours."
                min_age="$1"
                ;;
            --keep)
                shift
                (($# > 0)) || die "Missing value for --keep."
                keep="$1"
                ;;
            *)
                die "Unknown option for gc: $1"
                ;;
        esac
        shift
    done

    [[ -f "$CARGO_GC_SCRIPT" ]] || die "Missing Cargo GC script: $CARGO_GC_SCRIPT"
    resolve_python_cmd || die "Python 3.11+ is required for Cargo GC."

    local gc_script_path
    gc_script_path="$(to_native_path "$CARGO_GC_SCRIPT")"
    local gc_args=("$gc_script_path" --min-age-hours "$min_age" --keep "$keep")
    [[ "$dry_run" == "true" ]] && gc_args+=(--dry-run)
    [[ "$quiet" == "true" ]] && gc_args+=(--quiet)
    local dir
    for dir in "${PRIMARY_ROOT}/build/cargo" "${PRIMARY_ROOT}/build/wasm" "${CARGO_CACHE_DIR}" "${CARGO_CACHE_DIR}-wasm"; do
        if [[ -d "$dir" ]]; then
            gc_args+=(--target-dir "$(to_native_path "$dir")")
        fi
    done
    "${PYTHON_CMD[@]}" "${gc_args[@]}"
}

cmd_install_hooks() {
    local force=false
    while (($# > 0)); do
        case "$1" in
            --force)
                force=true
                ;;
            *)
                die "Unknown option for install-hooks: $1"
                ;;
        esac
        shift
    done
    ensure_managed_pre_push_hook "false" "$force"
}

cmd_discard() {
    if (($# < 1)); then
        die "Missing <slug>. Usage: scripts/wt.sh discard <slug> [--force]"
    fi
    local raw_slug="$1"
    shift
    local force=false
    while (($# > 0)); do
        case "$1" in
            --force)
                force=true
                ;;
            *)
                die "Unknown option for discard: $1"
                ;;
        esac
        shift
    done

    local slug branch wt_path has_branch=false
    slug="$(normalize_slug "$raw_slug")"
    branch="wt/${slug}"
    if branch_exists "$branch"; then
        has_branch=true
    fi
    wt_path="$(find_worktree_for_branch "$branch" || true)"

    if [[ "$has_branch" == "false" && -z "$wt_path" ]]; then
        die "No local branch or worktree found for '$branch'."
    fi

    local recorded_ids=()
    if [[ "$has_branch" == "true" ]]; then
        local recorded_id
        while IFS= read -r recorded_id; do
            recorded_ids+=("$recorded_id")
        done < <(read_branch_conversation_ids "$branch")
    fi

    if [[ -n "$wt_path" ]]; then
        if [[ "$wt_path" == "$PRIMARY_ROOT" ]]; then
            die "Refusing to discard primary checkout root."
        fi
        if [[ -d "$wt_path" ]]; then
            guard_not_inside_worktree "$wt_path"
            if is_dir_dirty "$wt_path" && [[ "$force" != "true" ]]; then
                echo "Worktree '$wt_path' has uncommitted changes:" >&2
                git -C "$wt_path" status --short >&2
                die "Re-run with --force to discard uncommitted changes in '$wt_path'."
            fi
            git -C "$PRIMARY_ROOT" worktree remove --force "$wt_path"
        fi
    fi

    git -C "$PRIMARY_ROOT" worktree prune
    if [[ "$has_branch" == "true" ]]; then
        git -C "$PRIMARY_ROOT" branch -D "$branch" >/dev/null
    fi
    sync_conversation_title "clear" "" "true" "" "false" "" ${recorded_ids[@]+"${recorded_ids[@]}"}
    echo "Discarded local worktree and branch '$branch'."
}

cmd_title() {
    if (($# < 1)); then
        die "Missing mode. Usage: scripts/wt.sh title <analyze|draft|building|review|merging|merging-all|clear> [--prefix <WT|WTC>] [--slug <slug>] [--origin-only] [--title <text>] [--fallback <text>]"
    fi
    local mode="$1"
    shift
    case "$mode" in
        analyze|draft|building|review|merging|merging-all|clear)
            ;;
        *)
            die "Unknown title mode '$mode'. Expected analyze, draft, building, review, merging, merging-all, or clear."
            ;;
    esac

    local raw_slug=""
    local title_override=""
    local fallback=""
    local prefix=""
    local origin_only=false
    while (($# > 0)); do
        case "$1" in
            --prefix)
                shift
                (($# > 0)) || die "Missing value for --prefix."
                prefix="$(validate_title_prefix "$1")"
                ;;
            --slug)
                shift
                (($# > 0)) || die "Missing value for --slug."
                raw_slug="$1"
                ;;
            --origin-only)
                origin_only=true
                ;;
            --title)
                shift
                (($# > 0)) || die "Missing value for --title."
                title_override="$1"
                ;;
            --fallback)
                shift
                (($# > 0)) || die "Missing value for --fallback."
                fallback="$1"
                ;;
            *)
                die "Unknown option for title: $1"
                ;;
        esac
        shift
    done

    if [[ "$origin_only" == "true" && -z "$raw_slug" ]]; then
        die "--origin-only requires --slug <slug>."
    fi
    if [[ "$mode" == "merging-all" ]]; then
        if [[ "$prefix" == "WTC" ]]; then
            die "Mode 'merging-all' does not support --prefix WTC."
        fi
        if [[ "$origin_only" == "true" ]]; then
            die "--origin-only is not supported with mode 'merging-all'."
        fi
        if [[ -n "$raw_slug" ]]; then
            die "--slug is not supported with mode 'merging-all'."
        fi
    fi
    if [[ -n "$title_override" ]] && [[ "$mode" == "clear" || "$origin_only" == "true" ]]; then
        die "--title cannot be combined with 'clear' or '--origin-only'."
    fi

    local recorded_ids=()
    if [[ -n "$raw_slug" ]]; then
        local slug branch
        slug="$(normalize_slug "$raw_slug")"
        branch="wt/${slug}"
        if [[ -z "$fallback" && "$mode" != "clear" && "$origin_only" != "true" ]]; then
            fallback="$(humanize_slug "$slug")"
        fi
        if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
            init_repo_context
            if [[ "$origin_only" != "true" && "$mode" != "clear" ]]; then
                record_branch_conversation_id "$branch"
            fi
            local recorded_id
            while IFS= read -r recorded_id; do
                recorded_ids+=("$recorded_id")
            done < <(read_branch_conversation_ids "$branch")
        fi
    fi

    sync_conversation_title "$mode" "$fallback" "false" "$prefix" "$origin_only" "$title_override" ${recorded_ids[@]+"${recorded_ids[@]}"}
}

main() {
    if (($# == 0)); then
        print_usage >&2
        exit 2
    fi

    local command="$1"
    shift

    case "$command" in
        -h|--help|help)
            print_usage
            exit 0
            ;;
        create|list|ready-list|resolve-this|status|preflight-merge|merge-squash|rollback-main|cleanup|discard|gc|install-hooks)
            init_repo_context
            ;;
        title)
            ;;
        *)
            echo "Unknown command: $command" >&2
            print_usage >&2
            exit 2
            ;;
    esac

    case "$command" in
        create)          cmd_create "$@" ;;
        list)            cmd_list "$@" ;;
        ready-list)      cmd_ready_list "$@" ;;
        resolve-this)    cmd_resolve_this "$@" ;;
        status)          cmd_status "$@" ;;
        preflight-merge) cmd_preflight_merge "$@" ;;
        merge-squash)    cmd_merge_squash "$@" ;;
        rollback-main)   cmd_rollback_main "$@" ;;
        cleanup)         cmd_cleanup "$@" ;;
        discard)         cmd_discard "$@" ;;
        gc)              cmd_gc "$@" ;;
        install-hooks)   cmd_install_hooks "$@" ;;
        title)           cmd_title "$@" ;;
    esac
}

main "$@"
