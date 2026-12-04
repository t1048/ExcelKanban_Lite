# -*- coding: utf-8 -*-
from __future__ import annotations

import json
from typing import Any, Dict, List

from .task_store import TaskStore


def _parse(payload: Any) -> Any:
    return json.loads(payload) if isinstance(payload, str) else payload


def _task_key(value: Any) -> Any:
    """画面から渡されたタスク指定 (No または行 ID) を正規化する。"""
    if isinstance(value, dict):
        value = value.get("id") or value.get("No")
    if isinstance(value, str) and value.strip().isdigit():
        return int(value.strip())
    return value


def push_excel_update(window, store: TaskStore, extra: Dict[str, Any] | None = None):
    payload = store.get_state_snapshot()
    payload["source"] = "external"
    if extra:
        payload.update(extra)
    json_payload = json.dumps(payload, ensure_ascii=False, default=str)
    script = (
        "if (window.__kanban_receive_update) {"
        f" window.__kanban_receive_update({json_payload});"
        " }"
    )
    try:
        window.evaluate_js(script)
    except Exception as exc:  # pragma: no cover - depends on runtime
        print(f"[kanban] Failed to push update to frontend: {exc}")


class JsApi:
    def __init__(self, store: TaskStore):
        self.store = store

    def get_tasks(self) -> List[Dict[str, Any]]:
        return self.store.get_tasks()

    def get_statuses(self) -> List[str]:
        return self.store.get_statuses()

    def get_validations(self) -> Dict[str, List[str]]:
        return self.store.get_validations()

    def get_state_snapshot(self) -> Dict[str, Any]:
        return self.store.get_state_snapshot()

    def update_validations(self, payload: Any) -> Dict[str, Any]:
        self.store.set_validations(_parse(payload) or {})
        return {
            "ok": True,
            "validations": self.store.get_validations(),
            "statuses": self.store.get_statuses(),
        }

    def add_task(self, payload: Any) -> Dict[str, Any]:
        return self.store.add_task(_parse(payload))

    def update_task(self, no_value: Any, patch: Any) -> Dict[str, Any]:
        return self.store.update_task(_task_key(no_value), _parse(patch))

    def move_task(self, no_value: Any, new_status: str) -> Dict[str, Any]:
        return self.store.move_task(_task_key(no_value), new_status)

    def delete_task(self, no_value: Any) -> bool:
        """タスクを配下のタスクごと削除する。"""
        return self.store.delete_task(_task_key(no_value))

    # ---- WBS (入れ子構造) ----
    def move_task_node(self, no_value: Any, parent: Any = None, before: Any = None) -> Dict[str, Any]:
        """タスクを parent の子として before の直前 (省略時は末尾) に移動する。"""
        return self.store.move_task_node(
            _task_key(no_value),
            _task_key(parent) if parent not in (None, "") else None,
            _task_key(before) if before not in (None, "") else None,
        )

    def indent_task(self, no_value: Any) -> Dict[str, Any]:
        return self.store.indent_task(_task_key(no_value))

    def outdent_task(self, no_value: Any) -> Dict[str, Any]:
        return self.store.outdent_task(_task_key(no_value))

    def has_unsaved_changes(self) -> bool:
        return self.store.has_unsaved_changes()

    def save_excel(self) -> Dict[str, Any]:
        """保存し、他ユーザーの変更をマージした最新状態も合わせて返す。"""
        info = self.store.save_excel_detailed()
        snapshot = self.store.get_state_snapshot()
        snapshot.update(info)
        return snapshot

    def reload_from_excel(self) -> Dict[str, Any]:
        conflicts = self.store.load_excel()
        snapshot = self.store.get_state_snapshot()
        snapshot["ok"] = True
        snapshot["conflicts"] = conflicts or []
        return snapshot

    def find_conflict_copies(self) -> List[str]:
        return [str(p) for p in self.store.find_conflict_copies()]

    def merge_conflict_copies(self, paths: Any = None) -> Dict[str, Any]:
        info = self.store.merge_conflict_copies(_parse(paths) or None)
        snapshot = self.store.get_state_snapshot()
        snapshot.update(info)
        return snapshot

    def ignore_conflict_copies(self, paths: Any) -> bool:
        self.store.ignore_conflict_copies(_parse(paths) or [])
        return True
