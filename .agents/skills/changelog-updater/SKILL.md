---
name: changelog-updater
description: Updates CHANGELOG.md under [Unreleased] (Keep a Changelog) for end-user changes only. Skip if missing, internal, or fixing unreleased code.
---

# Changelog Updater

Maintain `CHANGELOG.md` per Keep a Changelog 1.1.0 and SemVer 2.0.0.
- **Skip:** Missing `CHANGELOG.md` (never create unless requested); fixes to code added under `## [Unreleased]`; internal work (formatting, refactors, build config, agent rules/skills, tests) with no user-visible impact.
- **Include:** User-visible features, behavior, UI, plugin, MCP, sync, or `.nom` changes, and bug/perf fixes affecting a released version.

## Rules
1. Confirm `CHANGELOG.md` exists and the change impacts users vs the latest release tag; else stop.
2. Put entries ONLY under `## [Unreleased]` (insert above latest `## [X.Y.Z] - YYYY-MM-DD` if absent; never leave empty).
3. Use only non-empty headings from `### Added`, `### Changed`, `### Deprecated`, `### Removed`, `### Fixed`, `### Security` (blank line after heading).
4. **Wording (`P-LANG-RULES`):** 1 concise sentence (8 to 20 words), matching action verb, user outcome only (zero code internals: no paths, symbols, wire encodings, `O(N)`, or test names; e.g., `Reduced vault indexing time for large plain-text vaults.`). Consolidate/update existing `[Unreleased]` bullets when superseded.
