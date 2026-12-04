# AGENTS.md

## Architecture

- PyWebView desktop app that visualizes Excel rows as a Kanban board, list, timeline (gantt), and calendar.
- **Backend**: Python, recently refactored from monolithic `backend/backend.py` into a `backend/` package (`constants`, `excel_watcher`, `gui_dialog`, `js_api`, `main`, `task_store`, `utils`, `wbs`).
- **Task model is a nested tree (WBS)**, not fixed categories. Each row has a parent id (`__kanban_parent`) and a sibling sort key (`__kanban_order`). WBS numbers / levels / progress are always *derived* (`backend/wbs.py`, `frontend/scripts/wbsTree.js` — keep the two in sync), never stored as data.
- **Frontend**: Vanilla HTML/JS/CSS. No bundler, no framework.
- `backend/__init__.py` re-exports all public APIs. `backend/backend.py` is a backward-compatible wrapper that injects the repo root into `sys.path` so `python backend/backend.py` still works.

## Entry Points

- **CLI**: `python backend/backend.py --excel ./data/task.xlsx --html ./frontend/pages/index.html`
- **Real startup logic**: `backend/main.py::main()` — argparse, Tkinter option dialog, webview window, watchdog bootstrap.
- **HTML pages** (open directly in browser for mock-data UI testing):
  - `frontend/pages/index.html` — Kanban
  - `frontend/pages/list.html` — List/table view
  - `frontend/pages/timeline.html` — Timeline/gantt view
  - `frontend/pages/calendar.html` — Calendar view

## Developer Commands

- **Run app**: `python backend/backend.py`
- **Install deps**: `pip install -r requirements.txt`
- **Tests**: `python -m pytest tests/`  
  ⚠️ **Do not use bare `pytest`** — it fails with `ModuleNotFoundError: No module named 'backend'`. Always invoke via `python -m pytest`.
- **Single test**: `python -m pytest tests/test_task_store_bootstrap.py::test_bootstrap_persists_ids_and_respects_local_changes -v`

## Key Files & Boundaries

| Area | File | Responsibility |
|------|------|--------------|
| Backend entry | `backend/main.py` | Argparse, webview window, watcher bootstrap |
| Excel I/O | `backend/task_store.py` | pandas/openpyxl read/write, hidden `__kanban_id` column, backup rotation |
| JS bridge | `backend/js_api.py` | PyWebView `js_api` methods exposed to frontend |
| File watcher | `backend/excel_watcher.py` | watchdog / polling observer for external Excel changes |
| Startup dialog | `backend/gui_dialog.py` | Tkinter GUI to pick Excel file and options |
| WBS tree | `backend/wbs.py` | Pure tree building (cycle / orphan safe), WBS numbering, order helpers |
| WBS tree (JS) | `frontend/scripts/wbsTree.js` | Same rules as `wbs.py`; decorates tasks with `wbs`, `level`, `path`, `progress`, `rollupDue` |
| Shared frontend | `frontend/scripts/common.js` | Mock API (tree-aware), validation helpers, status colors, toast/loading UI. `sanitizeTaskList` re-decorates the tree — pass the whole list after any change |
| Shared modal | `frontend/scripts/modalHelper.js` | Task create/edit modal with parent picker, used by all pages |
| Excel sync UI | `frontend/scripts/excelSync.js` | Validation rule editing modal |

## Repo-Specific Quirks

- `backend/backend.py` must not import from `.main` at module level without `sys.path` manipulation — when run as `python backend/backend.py`, Python resolves `backend` to the file itself. The wrapper adds `repo_root` to `sys.path` before importing the package.
- `ExecOption.json` (launch options cache) is stored next to `backend/main.py`, i.e. inside the `backend/` directory.
- Excel **must** contain (or will auto-create) these columns: `ステータス`, `タスク`, `担当者`, `優先度`, `期限`, `備考`. Hidden meta columns: `__kanban_id` (stable row id), `__kanban_parent`, `__kanban_order`. A leading `WBS` column is written on save (display only; on read it is used solely to infer the parent of id-less rows typed in Excel). Rows are written in DFS order with Excel row outline levels.
- Legacy files with `大分類` / `中分類` (and no `__kanban_parent`) are migrated on read into deterministic `grp-…` parent tasks; the legacy columns are dropped on the next save.
- Structure API (`js_api.py`): `add_task` accepts `parentId` / `beforeId`; `update_task` accepts `parentId`; `move_task_node(task, parent, before)`, `indent_task`, `outdent_task`; `delete_task` removes the whole subtree. `get_tasks` returns tasks in WBS (DFS) order with `parentId`, `wbs`, `level`, `childCount`.
- Backups are written next to the target Excel file: `{stem}.bak_YYYYMMDD_HHMMSS.xlsx`. Max 10 backups, rotated by mtime. The backup is the file **before** it is overwritten.
- Multi-user safety (shared / cloud folders): `TaskStore` keeps a "base" snapshot (last synced Excel content) and does a cell-level 3-way merge (base / local / current file) on every save and on every external reload. Local wins on same-cell conflicts and the conflict is reported to the UI. Do not reintroduce "write the in-memory DataFrame over the file" logic.
- `load_excel()` must never create the file after the first load (cloud sync can remove it temporarily). Saving uses `{name}.kanban.lock` + temp file + `os.replace`.
- Task `No` is a per-session stable number keyed by `__kanban_id` (not the row position), so frontend references stay valid across reloads/deletes. Tasks also carry `id`; the API accepts either.
- `backend/gui_dialog.py` imports tkinter lazily so the package (and tests) import without tkinter.
- Python 3.10+ required (`str \| None` annotations).
- `.kilo/package.json` is for the KiloCode editor plugin, not the app runtime.
- `ExcelKanban_Lite.bat` references a hard-coded Miniconda path and has encoding issues; treat as user-local helper, not a supported build script.
