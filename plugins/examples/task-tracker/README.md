# Task tracker (Declarative example plugin)

Zero-code external plugin demonstrating `NOM Base 1.0.0` declarative views (`table`, `list`, and `board`) paired with a `STRAT-RULESET 0.5.0` schema.

## Security profile

- Execution model: `declarative_only`
- Isolation level: `data_model_only`
- Code auditability: `declarative_data`
- Risk level: `low`
- JavaScript files: `0`
- WASM binaries: `0`

## Bundled files

- `plugin.nom`: Manifest declaring `ruleset_file` and three `view_file` entries.
- `rulesets/tasks.nom`: Schema for `task-tracker::task` entities.
- `views/task-board.nom`: Kanban board grouped by `status` (`todo`, `in_progress`, `review`, `done`).
- `views/task-table.nom`: Sortable table with all six safe-DOM cell renderers (`text`, `badge`, `date`, `link`, `boolean`, `number`).
- `views/task-list.nom`: Compact active task list filtered to open statuses.
