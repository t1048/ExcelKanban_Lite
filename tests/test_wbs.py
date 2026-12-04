"""タスクの入れ子 (WBS) 構造のテスト。"""
import datetime as dt
from pathlib import Path

import pytest

pytest.importorskip("openpyxl")

from openpyxl import Workbook, load_workbook

from backend.constants import META_PARENT_COLUMN, TASK_COLUMNS, WBS_COLUMN
from backend.task_store import TaskStore
from backend.wbs import build_tree


def _by_title(store, title):
    return next(t for t in store.get_tasks() if t["タスク"] == title)


def _outline(store):
    """(WBS, タスク) の一覧を表示順で返す。"""
    return [(t["wbs"], t["タスク"]) for t in store.get_tasks()]


@pytest.fixture
def path(tmp_path):
    return tmp_path / "wbs.xlsx"


@pytest.fixture
def project(path):
    """
    1 設計
      1.1 画面設計
      1.2 DB設計
    2 実装
    """
    store = TaskStore(path)
    design = store.add_task({"タスク": "設計"})
    store.add_task({"タスク": "画面設計", "parentId": design["id"]})
    store.add_task({"タスク": "DB設計", "parentId": design["No"]})
    store.add_task({"タスク": "実装"})
    return store


def test_children_are_nested_and_numbered(project):
    assert _outline(project) == [
        ("1", "設計"),
        ("1.1", "画面設計"),
        ("1.2", "DB設計"),
        ("2", "実装"),
    ]
    design = _by_title(project, "設計")
    assert design["level"] == 0
    assert design["childCount"] == 2
    screen = _by_title(project, "画面設計")
    assert screen["level"] == 1
    assert screen["parentId"] == design["id"]


def test_insert_before_sibling(project):
    design = _by_title(project, "設計")
    db = _by_title(project, "DB設計")
    project.add_task({"タスク": "要件整理", "parentId": design["id"], "beforeId": _by_title(project, "画面設計")["id"]})
    project.add_task({"タスク": "API設計", "parentId": design["id"], "beforeId": db["id"]})
    assert [t for _, t in _outline(project)] == ["設計", "要件整理", "画面設計", "API設計", "DB設計", "実装"]


def test_indent_and_outdent(project):
    impl = _by_title(project, "実装")
    project.indent_task(impl["No"])  # 設計 の最後の子になる
    assert _outline(project)[-1] == ("1.3", "実装")
    test = project.add_task({"タスク": "テスト", "parentId": impl["id"]})
    assert _by_title(project, "テスト")["wbs"] == "1.3.1"
    project.outdent_task(impl["No"])
    assert _outline(project) == [
        ("1", "設計"),
        ("1.1", "画面設計"),
        ("1.2", "DB設計"),
        ("2", "実装"),
        ("2.1", "テスト"),
    ]
    with pytest.raises(ValueError):
        project.outdent_task(impl["No"])
    with pytest.raises(ValueError):
        project.indent_task(_by_title(project, "設計")["No"])
    assert test["id"]


def test_cannot_move_under_own_descendant(project):
    design = _by_title(project, "設計")
    with pytest.raises(ValueError):
        project.move_task_node(design["No"], _by_title(project, "画面設計")["id"])
    with pytest.raises(ValueError):
        project.update_task(design["No"], {"parentId": design["id"]})


def test_move_to_other_parent_and_root(project):
    project.move_task_node(_by_title(project, "DB設計")["No"], _by_title(project, "実装")["id"])
    assert _by_title(project, "DB設計")["wbs"] == "2.1"
    project.move_task_node(_by_title(project, "DB設計")["No"], None, _by_title(project, "設計")["id"])
    assert [t for _, t in _outline(project)] == ["DB設計", "設計", "画面設計", "実装"]
    # update_task の parentId でも移動できる
    project.update_task(_by_title(project, "DB設計")["No"], {"parentId": _by_title(project, "設計")["id"]})
    assert _by_title(project, "DB設計")["wbs"] == "1.2"


def test_delete_removes_subtree(project):
    project.delete_task(_by_title(project, "設計")["No"])
    assert _outline(project) == [("1", "実装")]


def test_structure_is_persisted_and_visible_in_excel(project, path):
    project.save_excel()
    reopened = TaskStore(path)
    assert _outline(reopened) == _outline(project)

    ws = load_workbook(path).active
    headers = [c.value for c in ws[1]]
    assert headers[0] == WBS_COLUMN
    assert headers[1:1 + len(TASK_COLUMNS)] == TASK_COLUMNS
    assert [ws.cell(row=r, column=1).value for r in range(2, 6)] == ["1", "1.1", "1.2", "2"]
    task_col = headers.index("タスク") + 1
    assert ws.cell(row=3, column=task_col).alignment.indent == 1
    assert ws.row_dimensions[3].outline_level == 1
    assert ws.row_dimensions[2].outline_level == 0
    # 保存し直しても変更扱いにならない
    reopened.save_excel()
    reopened.load_excel()
    assert not reopened.has_unsaved_changes()


def test_concurrent_move_and_edit_are_merged(project, path):
    project.save_excel()
    alice = TaskStore(path)
    bob = TaskStore(path)
    alice.move_task_node(_by_title(alice, "DB設計")["No"], _by_title(alice, "実装")["id"])
    bob.update_task(_by_title(bob, "DB設計")["No"], {"担当者": "Bob"})
    bob.add_task({"タスク": "結合テスト", "parentId": _by_title(bob, "実装")["id"]})
    alice.save_excel()
    assert bob.save_excel_detailed()["conflicts"] == []
    final = TaskStore(path)
    assert _outline(final) == [
        ("1", "設計"),
        ("1.1", "画面設計"),
        ("2", "実装"),
        ("2.1", "DB設計"),
        ("2.2", "結合テスト"),
    ]
    assert _by_title(final, "DB設計")["担当者"] == "Bob"


def test_child_added_under_remotely_deleted_parent_moves_to_root(project, path):
    project.save_excel()
    alice = TaskStore(path)
    bob = TaskStore(path)
    alice.delete_task(_by_title(alice, "実装")["No"])
    bob.add_task({"タスク": "単体テスト", "parentId": _by_title(bob, "実装")["id"]})
    alice.save_excel()
    result = bob.save_excel_detailed()
    assert any(c["type"] == "orphaned" for c in result["conflicts"])
    final = TaskStore(path)
    assert ("2", "単体テスト") in _outline(final)
    assert "実装" not in [t for _, t in _outline(final)]


def test_row_added_in_excel_uses_wbs_number_for_parent(project, path):
    project.save_excel()
    wb = load_workbook(path)
    ws = wb.active
    headers = [c.value for c in ws[1]]
    row = [None] * len(headers)
    row[headers.index(WBS_COLUMN)] = "2.1"
    row[headers.index("タスク")] = "Excel で追加した子"
    ws.append(row)
    wb.save(path)

    store = TaskStore(path)
    assert _by_title(store, "Excel で追加した子")["wbs"] == "2.1"
    assert _by_title(store, "Excel で追加した子")["parentId"] == _by_title(store, "実装")["id"]


def test_legacy_category_columns_are_migrated(path):
    wb = Workbook()
    ws = wb.active
    ws.append(["No", "ステータス", "大分類", "中分類", "タスク", "担当者", "優先度", "期限", "備考"])
    ws.append([1, "完了", "案件A", "設計", "画面", "", "中", dt.date(2025, 1, 1), ""])
    ws.append([2, "未着手", "案件A", "実装", "API", "", "中", None, ""])
    ws.append([3, "完了", "案件A", "設計", "DB", "", "中", None, ""])
    ws.append([4, "未着手", "", "", "雑務", "", "", None, ""])
    wb.save(path)

    store = TaskStore(path)
    assert _outline(store) == [
        ("1", "案件A"),
        ("1.1", "設計"),
        ("1.1.1", "画面"),
        ("1.1.2", "DB"),
        ("1.2", "実装"),
        ("1.2.1", "API"),
        ("2", "雑務"),
    ]
    assert _by_title(store, "設計")["ステータス"] == "完了"
    assert _by_title(store, "案件A")["ステータス"] == "進行中"
    ids_first = {t["タスク"]: t["id"] for t in store.get_tasks()}
    store.load_excel()  # 何度読み直しても同じ ID になる
    assert {t["タスク"]: t["id"] for t in store.get_tasks()} == ids_first
    assert not store.has_unsaved_changes()

    store.save_excel()
    headers = [c.value for c in load_workbook(path).active[1]]
    assert "大分類" not in headers and "中分類" not in headers
    assert META_PARENT_COLUMN in headers
    assert _outline(TaskStore(path)) == _outline(store)


def test_build_tree_breaks_cycles_and_missing_parents():
    tree = build_tree(["a", "b", "c", "d"], ["b", "a", "zzz", "c"], [1, 1, 2, None])
    # a と b は循環 → a を最上位に、c は親が存在しない → 最上位
    assert tree.parent["a"] == ""
    assert tree.parent["b"] == "a"
    assert tree.parent["c"] == ""
    assert tree.order == ["a", "b", "c", "d"]
    assert tree.wbs == {"a": "1", "b": "1.1", "c": "2", "d": "2.1"}
