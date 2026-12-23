"""共有フォルダ上の同じ Excel を 2 人で開いているときの保存を確認する。

a / b はそれぞれ別の PC で動いているアプリに相当し、b には a の保存がまだ届いていない。
"""
from pathlib import Path

import pytest

pytest.importorskip("openpyxl")

from openpyxl import Workbook, load_workbook

from backend.backend import TASK_COLUMNS, TaskStore


@pytest.fixture
def shared(tmp_path: Path):
    path = tmp_path / "task.xlsx"
    wb = Workbook()
    ws = wb.active
    ws.append(TASK_COLUMNS)
    for name in ("タスク1", "タスク2", "タスク3"):
        ws.append(["未着手", "分類", "", name, "", "中", None, "メモ"])
    wb.save(path)
    return path, TaskStore(path), TaskStore(path)


def _tasks(path: Path):
    return {t["タスク"]: t for t in TaskStore(path).get_tasks()}


def test_different_tasks_are_both_kept(shared):
    path, a, b = shared
    a.move_task(1, "完了")
    b.move_task(2, "進行中")
    a.save_excel()
    b.save_excel()

    tasks = _tasks(path)
    assert tasks["タスク1"]["ステータス"] == "完了"
    assert tasks["タスク2"]["ステータス"] == "進行中"
    # 保存した側のアプリにも、相手の変更が取り込まれている
    assert b.get_tasks()[0]["ステータス"] == "完了"


def test_added_and_deleted_tasks_are_both_kept(shared):
    path, a, b = shared
    a.delete_task(1)
    a.add_task({"タスク": "aの追加", "ステータス": "未着手"})
    b.add_task({"タスク": "bの追加", "ステータス": "未着手"})
    b.move_task(3, "進行中")
    a.save_excel()
    b.save_excel()

    tasks = _tasks(path)
    assert set(tasks) == {"タスク2", "タスク3", "aの追加", "bの追加"}
    assert tasks["タスク3"]["ステータス"] == "進行中"


def test_same_task_is_overwritten_by_the_last_save(shared):
    path, a, b = shared
    a.move_task(1, "完了")
    b.update_task(1, {"備考": "bのメモ"})
    a.save_excel()
    b.save_excel()

    task = _tasks(path)["タスク1"]
    assert (task["ステータス"], task["備考"]) == ("未着手", "bのメモ")


def test_unsaved_input_rules_survive_the_reload(shared):
    path, a, b = shared
    b.set_validations({"担当者": ["佐藤", "鈴木"]})
    a.move_task(1, "完了")
    a.save_excel()
    b.save_excel()

    assert TaskStore(path).get_validations()["担当者"] == ["佐藤", "鈴木"]
    assert _tasks(path)["タスク1"]["ステータス"] == "完了"


def test_input_rules_saved_by_the_other_person_are_kept(shared):
    path, a, b = shared
    a.set_validations({"担当者": ["佐藤"]})
    a.save_excel()
    b.move_task(2, "進行中")
    b.save_excel()

    assert TaskStore(path).get_validations()["担当者"] == ["佐藤"]


def test_rows_typed_or_copied_in_excel_are_not_duplicated(shared):
    path, _, _ = shared
    wb = load_workbook(path)
    ws = wb.active
    typed = [None] * ws.max_column
    typed[TASK_COLUMNS.index("ステータス")] = "未着手"
    typed[TASK_COLUMNS.index("タスク")] = "手入力"
    ws.append(typed)
    copied = [cell.value for cell in ws[2]]  # 行ID ごと複製された行
    copied[TASK_COLUMNS.index("タスク")] = "複製"
    ws.append(copied)
    wb.save(path)

    store = TaskStore(path)
    store.move_task(4, "進行中")
    store.move_task(5, "完了")
    store.save_excel()

    rows = [(t["タスク"], t["ステータス"]) for t in TaskStore(path).get_tasks()]
    assert rows == [
        ("タスク1", "未着手"),
        ("タスク2", "未着手"),
        ("タスク3", "未着手"),
        ("手入力", "進行中"),
        ("複製", "完了"),
    ]


def test_save_recreates_a_missing_file(shared):
    path, a, _ = shared
    a.move_task(1, "完了")
    path.unlink()
    a.save_excel()

    tasks = _tasks(path)
    assert set(tasks) == {"タスク1", "タスク2", "タスク3"}
    assert tasks["タスク1"]["ステータス"] == "完了"


def test_blank_columns_can_be_edited_after_saving(shared):
    path, a, _ = shared
    a.move_task(1, "完了")
    a.save_excel()
    # 中分類・担当者・期限は、どの行も空欄のまま読み直されている
    a.update_task(1, {"中分類": "企画", "担当者": "佐藤", "期限": "2026-12-25"})
    a.save_excel()

    task = _tasks(path)["タスク1"]
    assert (task["中分類"], task["担当者"], task["期限"]) == ("企画", "佐藤", "2026-12-25")
