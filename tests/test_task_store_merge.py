"""共有フォルダ / クラウド同期で複数人が同じ Excel を編集するケースのテスト。"""
import datetime as dt
import shutil
from pathlib import Path

import pytest

pytest.importorskip("openpyxl")

from openpyxl import Workbook, load_workbook

from backend import task_store as task_store_module
from backend.constants import META_ID_COLUMN, TASK_COLUMNS
from backend.task_store import ExcelAccessError, TaskStore


def _write_plain_workbook(path: Path, rows):
    wb = Workbook()
    ws = wb.active
    ws.title = "Sheet1"
    ws.append(TASK_COLUMNS)
    for row in rows:
        ws.append(row)
    wb.save(path)


def _row(title, status="未着手", assignee="", notes=""):
    return [status, "", "", title, assignee, "中", dt.date(2025, 1, 1), notes]


def _titles(store):
    return [t["タスク"] for t in store.get_tasks()]


def _by_title(store, title):
    return next(t for t in store.get_tasks() if t["タスク"] == title)


@pytest.fixture
def shared_file(tmp_path):
    path = tmp_path / "shared" / "task.xlsx"
    path.parent.mkdir()
    _write_plain_workbook(path, [_row("A"), _row("B"), _row("C")])
    return path


def test_missing_file_and_folder_are_created(tmp_path):
    path = tmp_path / "not" / "yet" / "task.xlsx"
    store = TaskStore(path)
    assert path.exists()
    assert store.get_tasks() == []
    store.add_task({"タスク": "新規"})
    store.save_excel()
    assert _titles(TaskStore(path)) == ["新規"]


def test_invalid_path_raises_friendly_error(tmp_path):
    with pytest.raises(ExcelAccessError):
        TaskStore(tmp_path / "task.csv")
    folder = tmp_path / "folder.xlsx"
    folder.mkdir()
    with pytest.raises(ExcelAccessError):
        TaskStore(folder)


def test_reload_does_not_recreate_file_while_sync_removed_it(shared_file):
    store = TaskStore(shared_file)
    shared_file.unlink()
    with pytest.raises(ExcelAccessError):
        store.load_excel()
    assert not shared_file.exists()
    assert _titles(store) == ["A", "B", "C"]


def test_concurrent_edits_on_different_rows_are_merged(shared_file):
    alice = TaskStore(shared_file)
    bob = TaskStore(shared_file)

    alice.update_task(_by_title(alice, "A")["No"], {"ステータス": "進行中"})
    bob.update_task(_by_title(bob, "B")["No"], {"担当者": "Bob"})

    alice.save_excel()
    result = bob.save_excel_detailed()
    assert result["conflicts"] == []

    final = TaskStore(shared_file)
    assert _by_title(final, "A")["ステータス"] == "進行中"
    assert _by_title(final, "B")["担当者"] == "Bob"
    # Bob の画面にも Alice の変更が反映される
    assert _by_title(bob, "A")["ステータス"] == "進行中"


def test_concurrent_edits_on_different_fields_of_same_row_are_merged(shared_file):
    alice = TaskStore(shared_file)
    bob = TaskStore(shared_file)
    alice.update_task(_by_title(alice, "A")["No"], {"ステータス": "完了"})
    bob.update_task(_by_title(bob, "A")["No"], {"備考": "メモ"})
    alice.save_excel()
    assert bob.save_excel_detailed()["conflicts"] == []
    final = _by_title(TaskStore(shared_file), "A")
    assert final["ステータス"] == "完了"
    assert final["備考"] == "メモ"


def test_same_field_conflict_keeps_local_and_reports(shared_file):
    alice = TaskStore(shared_file)
    bob = TaskStore(shared_file)
    alice.update_task(_by_title(alice, "A")["No"], {"担当者": "Alice"})
    bob.update_task(_by_title(bob, "A")["No"], {"担当者": "Bob"})
    alice.save_excel()
    result = bob.save_excel_detailed()
    assert len(result["conflicts"]) == 1
    assert result["conflicts"][0]["column"] == "担当者"
    assert _by_title(TaskStore(shared_file), "A")["担当者"] == "Bob"
    # 上書き前の内容はバックアップに残っている
    backup = Path(result["backup"])
    assert backup.exists()
    assert "Alice" in [c.value for c in load_workbook(backup).active["F"]]


def test_rows_added_by_others_are_not_lost(shared_file):
    alice = TaskStore(shared_file)
    bob = TaskStore(shared_file)
    alice.add_task({"タスク": "Alice の追加"})
    bob.add_task({"タスク": "Bob の追加"})
    alice.save_excel()
    bob.save_excel()
    titles = _titles(TaskStore(shared_file))
    assert titles == ["A", "B", "C", "Alice の追加", "Bob の追加"]


def test_deletions_are_merged(shared_file):
    alice = TaskStore(shared_file)
    bob = TaskStore(shared_file)
    alice.delete_task(_by_title(alice, "A")["No"])
    bob.update_task(_by_title(bob, "C")["No"], {"ステータス": "完了"})
    alice.save_excel()
    bob.save_excel()
    final = TaskStore(shared_file)
    assert _titles(final) == ["B", "C"]
    assert _by_title(final, "C")["ステータス"] == "完了"


def test_remote_delete_vs_local_edit_keeps_row(shared_file):
    alice = TaskStore(shared_file)
    bob = TaskStore(shared_file)
    alice.delete_task(_by_title(alice, "A")["No"])
    bob.update_task(_by_title(bob, "A")["No"], {"備考": "まだ必要"})
    alice.save_excel()
    result = bob.save_excel_detailed()
    assert any(c["type"] == "modified_locally_deleted_remotely" for c in result["conflicts"])
    assert "A" in _titles(TaskStore(shared_file))


def test_external_excel_edit_is_merged_on_reload(shared_file):
    store = TaskStore(shared_file)
    store.update_task(_by_title(store, "B")["No"], {"担当者": "Local"})

    wb = load_workbook(shared_file)
    ws = wb.active
    headers = [c.value for c in ws[1]]
    for row in ws.iter_rows(min_row=2):
        if row[headers.index("タスク")].value == "A":
            row[headers.index("備考")].value = "Excel で編集"
    ws.append(_row("Excel で追加"))
    wb.save(shared_file)

    store.load_excel()
    assert _by_title(store, "A")["備考"] == "Excel で編集"
    assert _by_title(store, "B")["担当者"] == "Local"
    assert "Excel で追加" in _titles(store)
    assert store.has_unsaved_changes()


def test_rows_without_id_keep_stable_identity(shared_file):
    store = TaskStore(shared_file)
    wb = load_workbook(shared_file)
    wb.active.append(_row("ID なし"))
    wb.save(shared_file)

    store.load_excel()
    first = _by_title(store, "ID なし")
    store.load_excel()
    second = _by_title(store, "ID なし")
    assert first["id"] == second["id"]
    assert first["No"] == second["No"]

    store.update_task(second["No"], {"担当者": "X"})
    store.save_excel()
    titles = _titles(TaskStore(shared_file))
    assert titles.count("ID なし") == 1


def test_no_is_stable_after_delete_and_reload(shared_file):
    store = TaskStore(shared_file)
    no_c = _by_title(store, "C")["No"]
    store.delete_task(_by_title(store, "A")["No"])
    store.load_excel()
    assert _by_title(store, "C")["No"] == no_c
    store.update_task(no_c, {"担当者": "Z"})
    assert _by_title(store, "C")["担当者"] == "Z"
    assert _by_title(store, "B")["担当者"] == ""
    # 行 ID でも指定できる
    store.update_task(_by_title(store, "B")["id"], {"担当者": "Y"})
    assert _by_title(store, "B")["担当者"] == "Y"


def test_deleted_row_reference_raises(shared_file):
    store = TaskStore(shared_file)
    no_a = _by_title(store, "A")["No"]
    store.delete_task(no_a)
    with pytest.raises(KeyError):
        store.update_task(no_a, {"担当者": "X"})


def test_save_waits_for_other_writer_lock(shared_file, monkeypatch):
    monkeypatch.setattr(task_store_module, "LOCK_WAIT_SECONDS", 0.3)
    store = TaskStore(shared_file)
    lock = shared_file.with_name(shared_file.name + ".kanban.lock")
    lock.write_text('{"host": "other", "pid": 1}', encoding="utf-8")
    with pytest.raises(ExcelAccessError):
        store.save_excel_detailed()
    lock.unlink()
    store.save_excel()


def test_conflict_copy_is_detected_and_merged(shared_file):
    alice = TaskStore(shared_file)
    alice.save_excel()  # ID 列を確定させる
    copy = shared_file.with_name("task-BOB-PC.xlsx")
    shutil.copy2(shared_file, copy)

    bob = TaskStore(copy)
    bob.add_task({"タスク": "Bob が競合コピーに追加"})
    bob.update_task(_by_title(bob, "A")["No"], {"担当者": "Bob"})
    bob.save_excel()

    alice.load_excel()
    assert alice.find_conflict_copies() == [copy]
    result = alice.merge_conflict_copies()
    assert "Bob が競合コピーに追加" in _titles(TaskStore(shared_file))
    assert result["added"] == 1
    assert any(c["type"] == "conflict_copy" for c in result["conflicts"])
    assert not copy.exists()
    assert list(shared_file.parent.glob("task-BOB-PC.merged_*.xlsx"))
    assert alice.find_conflict_copies() == []


def test_backups_are_rotated(shared_file):
    store = TaskStore(shared_file)
    for i in range(task_store_module.MAX_BACKUP_COUNT + 3):
        store.update_task(_by_title(store, "A")["No"], {"備考": str(i)})
        store.save_excel()
    backups = list(shared_file.parent.glob("task.bak_*.xlsx"))
    assert len(backups) == task_store_module.MAX_BACKUP_COUNT
    assert store.find_conflict_copies() == []


def test_formula_like_text_roundtrip_is_not_treated_as_change(shared_file):
    store = TaskStore(shared_file)
    store.update_task(_by_title(store, "A")["No"], {"備考": "=SUM(1,2)"})
    store.save_excel()
    store.load_excel()
    assert not store.has_unsaved_changes()
    assert _by_title(store, "A")["備考"] == "=SUM(1,2)"
