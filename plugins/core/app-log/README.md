# Core Diagnostic Logs Plugin (`app-log`)

First-party mandatory Core plugin (`origin core`, `required true`; version tracked in `plugin.nom` and `docs/codebase-map.md` Sec 1.2) providing Stratomicon's single-window diagnostic log console, Top Bar error/crash status pill, retained log file browser, structured event inspector, and core lock/index diagnostics drawer without WASM or external dependencies.

## Capabilities

- **Single-window Diagnostic logs console (`app-log:log-viewer`, `window_mode single`, `placement bottom`):** Virtualized console with incremental delta updates (`pluginGetLogsSince`), `Capture:` selector (`Trace`, `Debug`, `Info`; `Info` and above always record while enabled, while `Debug` and `Trace` record only when selected), Live/Paused follow tracking with unseen counter, Prev/Next error navigation, retained daily log file switching, plain `.log` and structured JSON export, and desktop log folder reveal.
- **Filter drawer (left):** Capture-aware minimum severity selector (live stream displays `Trace` and `Debug` only when active under `Capture`; retained log files remain inspectable across all recorded levels), structured search parser (`event:<token>`, `source:<token>`, `level:<token>`, `-<exclude>`, quoted phrases, optional case sensitivity), and toggleable Core subsystem and Plugin source pills.
- **Event detail drawer (bottom):** Structured metadata summary (UTC and local timestamps, severity, source, event token), copyable key-value field table, raw canonical line view, and one-click filter/copy actions.
- **Diagnostics drawer (right):** Live runtime buffer telemetry (bytes, lines, pruned count, per-plugin rate-limit drops), SQLite index health summary with Rebuild index trigger, and `CoreBridge` lock latency and contention telemetry (overall, parallel reads, writer-locked reads, writes, top operations, and reset).
- **Top Bar alert pill (`log-alerts`):** Conditional status button visible only when diagnostic logging is enabled and errors or crashes are recorded; clicking opens `app-log` filtered to errors.
- **Settings (`Settings -> Diagnostics`):** Controls `logging` module options (`enabled`, `level` with `Trace`/`Debug`/`Info`, `include_plugins`; disabling `enabled` clears buffers, deletes log files, and resets `level` to `info`) and device-local `app-log` viewer preferences (`timestamp_mode`, `wrap_lines`, `confirm_clear`).

## Security Boundaries

- Diagnostic read, clear, retained-file, lock-telemetry, and log-directory reveal operations require a verified Core plugin holding `log:read` / `log:manage`; external plugins are strictly excluded at both `CoreApi` and the frontend plugin sandbox.
- Retained log reads validate canonical `.log` filenames in `CoreApi` and reject path traversal, separators, and symlinks.
- All log text, structured fields, and telemetry values render strictly via DOM `textContent` (zero `innerHTML`).

## Search Syntax

| Expression | Effect |
| :--- | :--- |
| `term` | Match lines containing `term` |
| `"quoted phrase"` | Match lines containing the exact phrase |
| `event:sync` | Match entries whose event token contains `sync` |
| `source:app-pdf` | Match entries whose source label contains `app-pdf` |
| `level:warn` | Match entries with severity `warn` |
| `-debug` or `-source:UI` | Exclude matching entries |

## Keyboard Shortcuts

| Key | Action |
| :--- | :--- |
| `Ctrl+F` / `Cmd+F` | Open Filter drawer and focus search input |
| `ArrowUp` / `ArrowDown` | Move selected log line up or down |
| `End` | Resume live follow and scroll to bottom |
| `F` | Toggle live auto-follow pause |
