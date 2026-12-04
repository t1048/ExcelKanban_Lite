# -*- coding: utf-8 -*-
"""Excel を永続層とするタスクストア。

共有フォルダ / クラウド同期フォルダに置いた Excel を複数人で編集することを前提に、
次の方針で「上書きによる消失」を防ぐ。

* 各行は隠し列 ``__kanban_id`` で識別する。
* 最後に読み込んだ (または保存した) Excel の内容を「ベース」として保持し、
  保存時・外部変更検知時には **ベース / ローカル / 最新の Excel** の 3-way マージを
  セル (行 × 列) 単位で行う。
  - 片側だけが変更したセルはその変更を採用する。
  - 両側が同じセルを別の値に変更した場合はローカルを優先し、競合として報告する
    (上書き前のファイルはバックアップに残る)。
  - 他ユーザーが追加した行は残し、他ユーザーが削除した行はローカルで未編集なら削除する。
* 保存は一時ファイル → ``os.replace`` のアトミック置換。置換前のファイルを
  バックアップしてから書き込む。
* 同じ共有フォルダ上で複数のアプリが同時に保存しないよう、短時間のロックファイルを使う。
* クラウド同期ツールが作る「競合コピー」(例: ``task-PC名.xlsx`` / ``task (競合コピー).xlsx``)
  を検出し、取り込めるようにする。
"""
from __future__ import annotations

import datetime as dt
import hashlib
import io
import json
import os
import re
import shutil
import socket
import threading
import time
import uuid
import zipfile
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple

import pandas as pd
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment
from openpyxl.utils import get_column_letter, range_boundaries
from openpyxl.worksheet.datavalidation import DataValidation
from openpyxl.worksheet.properties import Outline

from .constants import (
    COMPLETED_STATUSES,
    DATA_COLUMNS,
    DEFAULT_STATUSES,
    DEFAULT_VALIDATIONS,
    HIDDEN_META_COLUMNS,
    LEGACY_CATEGORY_COLUMNS,
    META_ID_COLUMN,
    META_ORDER_COLUMN,
    META_PARENT_COLUMN,
    STRUCTURE_COLUMNS,
    TASK_COLUMNS,
    WBS_COLUMN,
)
from .utils import (
    format_priority,
    from_iso_date_str,
    normalize_priority,
    sanitize_text_for_excel,
    to_iso_date_str,
)
from .wbs import WbsTree, build_tree, needs_renumber, order_between, resolve_parent_by_wbs

MAX_BACKUP_COUNT = 10
SUPPORTED_SUFFIXES = (".xlsx", ".xlsm")

LOCK_STALE_SECONDS = 60.0
LOCK_WAIT_SECONDS = 10.0
READ_RETRY_COUNT = 4
READ_RETRY_DELAY = 0.5
WRITE_RETRY_COUNT = 5
WRITE_RETRY_DELAY = 0.6

_ZWSP = "​"
_INTERNAL_MARKERS = (".bak_", ".tmp_", ".merged_", ".kanban.lock")
_WBS_HINT_COLUMN = "__wbs_hint"
_LEGACY_GROUP_PREFIX = "grp-"
# Excel の行アウトライン (グループ化) は 7 段まで
_EXCEL_MAX_OUTLINE_LEVEL = 7
_EXCEL_MAX_INDENT = 15


class ExcelAccessError(RuntimeError):
    """Excel ファイルの読み書きに失敗したことを利用者向けメッセージ付きで表す。"""


# --------------------------------------------------------------------------- #
# 値の正規化 (比較用)
# --------------------------------------------------------------------------- #
def _is_missing(value: Any) -> bool:
    if value is None or value is pd.NA or value is pd.NaT:
        return True
    if isinstance(value, str):
        return value.strip() == ""
    try:
        return bool(pd.isna(value))
    except (TypeError, ValueError):
        return False


def _strip_formula_guard(text: str) -> str:
    """sanitize_text_for_excel が付けたゼロ幅スペースを取り除く。"""
    if text.startswith(_ZWSP) and text[1:2] in ("=", "+", "-", "@"):
        return text[1:]
    return text


def _norm_value(column: str, value: Any) -> Any:
    """3-way マージで値を比較するための正規化。"""
    if _is_missing(value):
        return None
    if column == "期限":
        iso = to_iso_date_str(value)
        return iso or None
    if isinstance(value, (pd.Timestamp, dt.datetime, dt.date)):
        return to_iso_date_str(value)
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        if isinstance(value, float) and value.is_integer():
            return int(value)
        return value
    text = str(value)
    if column == "優先度":
        normalized = normalize_priority(text)
        if isinstance(normalized, (int, float)):
            return _norm_value(column, normalized)
    text = _strip_formula_guard(text.replace("\r\n", "\n").replace("\r", "\n"))
    if column != "備考":
        text = text.strip()
    return text or None


def _norm_row(row: Dict[str, Any], columns: Iterable[str]) -> Dict[str, Any]:
    return {col: _norm_value(col, row.get(col)) for col in columns}


# --------------------------------------------------------------------------- #
# ファイルロック (共有フォルダ上の複数インスタンス同時保存対策)
# --------------------------------------------------------------------------- #
class _FileLock:
    def __init__(self, target: Path):
        self.path = target.with_name(f"{target.name}.kanban.lock")
        self._held = False

    def acquire(self, timeout: Optional[float] = None) -> bool:
        if timeout is None:
            timeout = LOCK_WAIT_SECONDS
        deadline = time.monotonic() + max(0.0, timeout)
        payload = json.dumps(
            {"host": socket.gethostname(), "pid": os.getpid(), "at": time.time()}
        ).encode("utf-8")
        while True:
            try:
                fd = os.open(str(self.path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            except FileExistsError:
                if self._is_stale():
                    try:
                        self.path.unlink()
                    except OSError:
                        pass
                    continue
                if time.monotonic() >= deadline:
                    return False
                time.sleep(0.2)
                continue
            except OSError:
                # 読み取り専用フォルダなど。ロック無しで続行する。
                return True
            try:
                os.write(fd, payload)
            finally:
                os.close(fd)
            self._held = True
            return True

    def _is_stale(self) -> bool:
        try:
            age = time.time() - self.path.stat().st_mtime
        except OSError:
            return True
        return age > LOCK_STALE_SECONDS

    def describe_owner(self) -> str:
        try:
            info = json.loads(self.path.read_text(encoding="utf-8"))
            return f"{info.get('host', '?')} (pid {info.get('pid', '?')})"
        except Exception:
            return "不明"

    def release(self) -> None:
        if not self._held:
            return
        self._held = False
        try:
            self.path.unlink()
        except OSError:
            pass


# --------------------------------------------------------------------------- #
# TaskStore
# --------------------------------------------------------------------------- #
class TaskStore:
    def __init__(
        self,
        excel_path: Path,
        sheet_name: str | None = None,
        *,
        create_if_missing: bool = True,
    ):
        self.excel_path = Path(excel_path)
        self._lock = threading.RLock()
        self._meta_id_column = META_ID_COLUMN
        self._df = pd.DataFrame(columns=DATA_COLUMNS + [META_ID_COLUMN])
        self._column_order: List[str] = list(DATA_COLUMNS) + [META_ID_COLUMN]
        self._statuses: List[str] = list(DEFAULT_STATUSES)
        self._requested_sheet_name: str | None = (
            sheet_name.strip() if isinstance(sheet_name, str) and sheet_name.strip() else None
        )
        self._sheet_name: str | None = self._requested_sheet_name
        self._validations: Dict[str, List[str]] = {
            key: list(values) for key, values in DEFAULT_VALIDATIONS.items()
        }
        self._last_saved_at: Optional[dt.datetime] = None
        self._last_saved_mtime: Optional[float] = None
        self._last_loaded_mtime: Optional[float] = None
        self._dirty_row_ids: Set[str] = set()
        self._deleted_row_ids: Set[str] = set()
        # 最後に Excel と同期した時点の内容 (行 ID → 正規化済みの行)
        self._base_rows: Dict[str, Dict[str, Any]] = {}
        self._base_columns: List[str] = list(DATA_COLUMNS)
        self._loaded_once = False
        self._validations_dirty = False
        # 行 ID → 画面に表示する番号 (セッション中は不変)
        self._no_by_id: Dict[str, int] = {}
        self._next_no = 1
        self._last_conflicts: List[Dict[str, Any]] = []
        self._ignored_conflict_copies: Set[str] = set()
        self._file_lock = _FileLock(self.excel_path)

        self._validate_path()
        if create_if_missing and not self.excel_path.exists():
            self._create_new_workbook()
        self.load_excel()

    # ------------------------------------------------------------------ #
    # パス / 新規作成
    # ------------------------------------------------------------------ #
    def _validate_path(self) -> None:
        if self.excel_path.exists() and self.excel_path.is_dir():
            raise ExcelAccessError(
                f"Excel ファイルではなくフォルダが指定されています: {self.excel_path}"
            )
        if self.excel_path.suffix.lower() not in SUPPORTED_SUFFIXES:
            raise ExcelAccessError(
                "対応している Excel 形式は .xlsx / .xlsm のみです: "
                f"{self.excel_path.name}"
            )

    def _create_new_workbook(self) -> None:
        try:
            self.excel_path.parent.mkdir(parents=True, exist_ok=True)
            wb = Workbook()
            ws = wb.active
            ws.title = self._requested_sheet_name or "Sheet1"
            header = [WBS_COLUMN] + TASK_COLUMNS + HIDDEN_META_COLUMNS
            ws.append(header)
            for idx, name in enumerate(header, start=1):
                if name in HIDDEN_META_COLUMNS:
                    ws.column_dimensions[get_column_letter(idx)].hidden = True
            tmp = self.excel_path.with_name(
                f"{self.excel_path.stem}.tmp_{uuid.uuid4().hex[:8]}{self.excel_path.suffix}"
            )
            wb.save(tmp)
            if self.excel_path.exists():  # 作成中に他ユーザーが置いた場合はそちらを尊重
                tmp.unlink(missing_ok=True)
                return
            os.replace(tmp, self.excel_path)
            print(f"[kanban] 新しい Excel ファイルを作成しました: {self.excel_path}")
        except OSError as exc:
            raise ExcelAccessError(
                f"Excel ファイルを作成できませんでした: {self.excel_path}\n{exc}"
            ) from exc

    # ------------------------------------------------------------------ #
    # 読み込み
    # ------------------------------------------------------------------ #
    def _read_workbook_state(
        self, path: Optional[Path] = None, *, allow_create_sheet: bool = False
    ) -> Tuple[pd.DataFrame, str, Dict[str, List[str]], bool]:
        """Excel を読み取り (DataFrame, シート名, 入力規則, ID 列の有無) を返す。

        書き込みは行わない。同期途中のファイルなどで読み込みに失敗した場合は少し待って再試行する。
        """
        path = path or self.excel_path
        last_exc: Optional[Exception] = None
        for attempt in range(READ_RETRY_COUNT):
            try:
                return self._read_workbook_state_once(path, allow_create_sheet)
            except FileNotFoundError:
                raise
            except (PermissionError, zipfile.BadZipFile, KeyError, EOFError, OSError) as exc:
                last_exc = exc
                if attempt + 1 < READ_RETRY_COUNT:
                    time.sleep(READ_RETRY_DELAY * (attempt + 1))
        raise ExcelAccessError(
            "Excel ファイルを読み込めませんでした。"
            "同期中・他のアプリで使用中・破損している可能性があります。\n"
            f"{path}\n({type(last_exc).__name__}: {last_exc})"
        ) from last_exc

    def _read_workbook_state_once(
        self, path: Path, allow_create_sheet: bool
    ) -> Tuple[pd.DataFrame, str, Dict[str, List[str]], bool]:
        with path.open("rb") as fp:
            data = fp.read()
        wb = load_workbook(io.BytesIO(data), data_only=True)
        try:
            requested = self._requested_sheet_name
            if requested and requested in wb.sheetnames:
                sheet_name = requested
            elif requested:
                if not allow_create_sheet:
                    raise ExcelAccessError(f"シート '{requested}' が見つかりません: {path.name}")
                sheet_name = requested
            else:
                sheet_name = self._sheet_name if self._sheet_name in wb.sheetnames else wb.sheetnames[0]

            validations: Dict[str, List[str]] = {
                key: list(values) for key, values in DEFAULT_VALIDATIONS.items()
            }
            rows: List[List[Any]] = []
            if sheet_name in wb.sheetnames:
                ws = wb[sheet_name]
                for column, values in self._extract_validations(wb, ws).items():
                    if values:
                        validations[column] = list(values)
                rows = [list(r) for r in ws.iter_rows(values_only=True)]
        finally:
            try:
                wb.close()
            except Exception:
                pass

        df = self._rows_to_dataframe(rows)
        had_meta_column = self._meta_id_column in df.columns
        if had_meta_column:
            missing_id = df[self._meta_id_column].map(_is_missing).tolist()
        else:
            missing_id = [True] * len(df)
        df = self._ensure_row_ids(df, deterministic=True)
        df = self._apply_wbs_hints(df, missing_id)
        return df, sheet_name, validations, had_meta_column

    def _rows_to_dataframe(self, rows: List[List[Any]]) -> pd.DataFrame:
        header_idx = None
        for idx, row in enumerate(rows):
            if any(not _is_missing(v) for v in row):
                header_idx = idx
                break
        if header_idx is None:
            df = pd.DataFrame(columns=TASK_COLUMNS)
        else:
            raw_header = rows[header_idx]
            headers: List[str] = []
            seen: Dict[str, int] = {}
            for i, value in enumerate(raw_header):
                name = "" if _is_missing(value) else str(value).strip()
                if not name:
                    name = f"列{i + 1}"
                if name in seen:
                    seen[name] += 1
                    name = f"{name}.{seen[name]}"
                else:
                    seen[name] = 0
                headers.append(name)
            body = []
            for row in rows[header_idx + 1:]:
                values = list(row) + [None] * (len(headers) - len(row))
                body.append(values[: len(headers)])
            df = pd.DataFrame(body, columns=headers, dtype=object)

        if "No" in df.columns:
            df = df.drop(columns=["No"])
        if WBS_COLUMN in df.columns:
            df = df.rename(columns={WBS_COLUMN: _WBS_HINT_COLUMN})
        # 自動生成された空列名 (列N) で中身が空のものは捨てる
        for col in list(df.columns):
            if re.fullmatch(r"列\d+", str(col)) and df[col].map(_is_missing).all():
                df = df.drop(columns=[col])
        legacy = META_PARENT_COLUMN not in df.columns and any(
            c in df.columns for c in LEGACY_CATEGORY_COLUMNS
        )
        for col in DATA_COLUMNS:
            if col not in df.columns:
                df[col] = None
        extra = [c for c in df.columns if c not in DATA_COLUMNS]
        df = df[DATA_COLUMNS + extra].copy()

        df["タスク"] = df["タスク"].map(lambda v: "" if _is_missing(v) else str(v).strip())
        df = df[df["タスク"] != ""].reset_index(drop=True)
        for col in df.columns:
            if col in ("期限", self._meta_id_column, META_PARENT_COLUMN, META_ORDER_COLUMN):
                continue
            df[col] = df[col].map(
                lambda v: _strip_formula_guard(v) if isinstance(v, str) else v
            )
        df["期限"] = df["期限"].map(self._coerce_date)
        df[META_PARENT_COLUMN] = df[META_PARENT_COLUMN].map(
            lambda v: None if _is_missing(v) else str(v).strip()
        )
        if legacy:
            df = self._migrate_legacy_categories(df)
        return df

    # ------------------------------------------------------------------ #
    # 旧形式 (大分類 / 中分類) からの移行・WBS 番号からの親推定
    # ------------------------------------------------------------------ #
    @staticmethod
    def _legacy_group_id(*names: str) -> str:
        basis = "\0".join(names)
        return _LEGACY_GROUP_PREFIX + hashlib.sha1(basis.encode("utf-8")).hexdigest()[:20]

    def _migrate_legacy_categories(self, df: pd.DataFrame) -> pd.DataFrame:
        """大分類 / 中分類 を「親タスク」に置き換える。

        同じ分類名からは常に同じ ID の親タスクを作る (決定的) ため、保存前に何度読み直しても、
        また複数人が同時に旧形式のファイルを開いても、同じタスクとして扱われマージできる。
        """
        def text(value: Any) -> str:
            return "" if _is_missing(value) else _strip_formula_guard(str(value)).strip()

        majors = df["大分類"].map(text).tolist() if "大分類" in df.columns else [""] * len(df)
        minors = df["中分類"].map(text).tolist() if "中分類" in df.columns else [""] * len(df)

        groups: Dict[str, Dict[str, Any]] = {}
        children_status: Dict[str, List[str]] = {}

        def ensure_group(gid: str, title: str, parent: Optional[str], order: float) -> None:
            if gid not in groups:
                groups[gid] = {"タスク": title, META_PARENT_COLUMN: parent, META_ORDER_COLUMN: order}

        parents: List[Optional[str]] = []
        for pos, (major, minor) in enumerate(zip(majors, minors)):
            parent: Optional[str] = None
            if major:
                parent = self._legacy_group_id("major", major)
                ensure_group(parent, major, None, pos - 0.5)
            if minor:
                minor_id = self._legacy_group_id("minor", major, minor)
                ensure_group(minor_id, minor, parent, pos - 0.25)
                parent = minor_id
            parents.append(parent)
            status = text(df.iloc[pos]["ステータス"])
            cur = parent
            while cur:
                children_status.setdefault(cur, []).append(status)
                cur = groups[cur][META_PARENT_COLUMN]

        df = df.copy()
        if self._meta_id_column not in df.columns:
            df[self._meta_id_column] = None
        df[META_PARENT_COLUMN] = parents
        df[META_ORDER_COLUMN] = [float(i) for i in range(len(df))]
        df = df.drop(columns=[c for c in LEGACY_CATEGORY_COLUMNS if c in df.columns])
        if not groups:
            return df

        def derive_status(statuses: List[str]) -> str:
            if statuses and all(s.lower() in COMPLETED_STATUSES for s in statuses):
                return "完了"
            if all(s in ("", "未着手") for s in statuses):
                return "未着手"
            return "進行中"

        rows = []
        for gid, info in groups.items():
            row = {col: None for col in df.columns}
            row.update(info)
            row["ステータス"] = derive_status(children_status.get(gid, []))
            row[self._meta_id_column] = gid
            rows.append(row)
        addition = pd.DataFrame(rows, columns=df.columns, dtype=object)
        return pd.concat([df, addition], ignore_index=True)

    def _apply_wbs_hints(self, df: pd.DataFrame, missing_id: List[bool]) -> pd.DataFrame:
        """Excel で直接追加された (ID の無い) 行は、WBS 列の番号から親を推定する。"""
        if _WBS_HINT_COLUMN not in df.columns:
            return df
        df = df.copy()
        hints = df[_WBS_HINT_COLUMN].tolist()
        ids = df[self._meta_id_column].astype(str).tolist()
        numbers = {
            rid: ("" if _is_missing(h) else str(h).strip()) for rid, h in zip(ids, hints)
        }
        for pos, rid in enumerate(ids):
            if pos >= len(missing_id) or not missing_id[pos]:
                continue
            if not _is_missing(df.at[pos, META_PARENT_COLUMN]):
                continue
            parent = resolve_parent_by_wbs(
                {k: v for k, v in numbers.items() if k != rid}, hints[pos]
            )
            if parent:
                df.at[pos, META_PARENT_COLUMN] = parent
        return df.drop(columns=[_WBS_HINT_COLUMN])

    @staticmethod
    def _coerce_date(value: Any):
        if _is_missing(value):
            return None
        if isinstance(value, dt.datetime):
            return value.date()
        if isinstance(value, dt.date):
            return value
        parsed = from_iso_date_str(str(value))
        return None if parsed is pd.NaT else parsed

    def _ensure_row_ids(self, df: pd.DataFrame, *, deterministic: bool = False) -> pd.DataFrame:
        df = df.copy()
        if self._meta_id_column not in df.columns:
            df[self._meta_id_column] = None
        occurrences: Dict[str, int] = {}
        seen_ids: Set[str] = set()
        for idx in df.index:
            value = df.at[idx, self._meta_id_column]
            text = "" if _is_missing(value) else str(value).strip()
            if text and text not in seen_ids:
                seen_ids.add(text)
                df.at[idx, self._meta_id_column] = text
                continue
            if deterministic:
                # ID の無い行 (Excel で直接追加された行など) は内容から決定的な ID を作り、
                # 再読込のたびに別の行として扱われるのを防ぐ。
                basis = json.dumps(
                    [_norm_value(c, df.at[idx, c]) for c in TASK_COLUMNS + [META_PARENT_COLUMN]],
                    ensure_ascii=False,
                    default=str,
                )
                count = occurrences.get(basis, 0)
                occurrences[basis] = count + 1
                new_id = "x" + hashlib.sha1(f"{basis}#{count}#{text}".encode("utf-8")).hexdigest()[:24]
            else:
                new_id = self._generate_row_id()
            while new_id in seen_ids:
                new_id = self._generate_row_id()
            seen_ids.add(new_id)
            df.at[idx, self._meta_id_column] = new_id
        return df

    def _generate_row_id(self) -> str:
        return uuid.uuid4().hex

    def _ensure_meta_columns(self, df: pd.DataFrame) -> pd.DataFrame:
        for col in STRUCTURE_COLUMNS + [self._meta_id_column]:
            if col not in df.columns:
                df[col] = None
        return df

    def load_excel(self, *, create_if_missing: bool = False):
        """Excel を読み込み、未保存のローカル変更とマージする。

        ファイルが存在しない場合、既定では新規作成しない (クラウド同期中に一時的に
        ファイルが消えた際に空ファイルで上書きしてしまうのを防ぐため)。
        """
        with self._lock:
            if not self.excel_path.exists():
                if create_if_missing or not self._loaded_once:
                    self._create_new_workbook()
                else:
                    raise ExcelAccessError(
                        f"Excel ファイルが見つかりません (同期中の可能性があります): {self.excel_path}"
                    )

            remote_df, sheet_name, validations, had_meta = self._read_workbook_state(
                allow_create_sheet=True
            )
            self._sheet_name = sheet_name
            if not self._validations_dirty:
                self._validations = validations

            persisted_mtime: Optional[float] = None
            if not had_meta and len(remote_df) > 0:
                persisted_mtime = self._persist_row_ids_to_workbook(remote_df)

            if not self._loaded_once:
                merged_df = remote_df.copy()
                conflicts: List[Dict[str, Any]] = []
            else:
                merged_df, conflicts = self._three_way_merge(remote_df)

            self._apply_synced_state(merged_df, remote_df)
            self._last_conflicts = conflicts
            self._loaded_once = True
            self._rebuild_statuses()

            mtime = persisted_mtime if persisted_mtime is not None else self._get_file_mtime()
            self._last_loaded_mtime = mtime
            if persisted_mtime is not None:
                self._last_saved_at = dt.datetime.now()
                self._last_saved_mtime = mtime
            elif self._last_saved_mtime is None:
                self._last_saved_mtime = mtime
            return conflicts

    def _apply_synced_state(self, merged_df: pd.DataFrame, remote_df: pd.DataFrame) -> None:
        """マージ結果をローカルに、最新 Excel をベースに設定し、差分から dirty を再計算する。"""
        columns = list(dict.fromkeys(list(merged_df.columns) + list(remote_df.columns)))
        compare_cols = [c for c in columns if c != self._meta_id_column]
        self._base_rows = {
            str(row[self._meta_id_column]): _norm_row(row, compare_cols)
            for row in remote_df.to_dict("records")
        }
        self._base_columns = compare_cols

        dirty: Set[str] = set()
        for row in merged_df.to_dict("records"):
            rid = str(row[self._meta_id_column])
            base = self._base_rows.get(rid)
            if base is None or base != _norm_row(row, compare_cols):
                dirty.add(rid)
        self._dirty_row_ids = dirty
        self._deleted_row_ids = {rid for rid in self._deleted_row_ids if rid in self._base_rows}

        extra = [c for c in merged_df.columns if c not in DATA_COLUMNS]
        merged_df = merged_df.reindex(columns=DATA_COLUMNS + extra).reset_index(drop=True)
        self._df = merged_df
        self._column_order = list(merged_df.columns)
        for rid in merged_df[self._meta_id_column].astype(str):
            self._assign_no(rid)

    # ------------------------------------------------------------------ #
    # 3-way マージ
    # ------------------------------------------------------------------ #
    def _three_way_merge(
        self, remote_df: pd.DataFrame, *, local_df: Optional[pd.DataFrame] = None,
        deleted_ids: Optional[Set[str]] = None, dirty_ids: Optional[Set[str]] = None,
        base_rows: Optional[Dict[str, Dict[str, Any]]] = None,
    ) -> Tuple[pd.DataFrame, List[Dict[str, Any]]]:
        local_df = self._ensure_row_ids(self._df if local_df is None else local_df)
        deleted_ids = set(self._deleted_row_ids if deleted_ids is None else deleted_ids)
        dirty_ids = set(self._dirty_row_ids if dirty_ids is None else dirty_ids)
        base_rows = self._base_rows if base_rows is None else base_rows

        columns = list(
            dict.fromkeys(
                DATA_COLUMNS
                + [c for c in remote_df.columns if c not in DATA_COLUMNS]
                + [c for c in local_df.columns if c not in DATA_COLUMNS]
            )
        )
        if self._meta_id_column in columns:
            columns.remove(self._meta_id_column)
        columns.append(self._meta_id_column)
        value_cols = [c for c in columns if c != self._meta_id_column]

        remote_records = remote_df.to_dict("records")
        local_records = local_df.to_dict("records")
        remote_map = {str(r[self._meta_id_column]): r for r in remote_records}
        local_map = {str(r[self._meta_id_column]): r for r in local_records}

        merged: List[Dict[str, Any]] = []
        conflicts: List[Dict[str, Any]] = []

        def label(row: Dict[str, Any]) -> str:
            return str(row.get("タスク") or "(無題)")

        for remote in remote_records:
            rid = str(remote[self._meta_id_column])
            base = base_rows.get(rid)
            if rid in deleted_ids:
                if base is not None and base != _norm_row(remote, value_cols):
                    conflicts.append({
                        "type": "deleted_locally_modified_remotely",
                        "task": label(remote),
                        "message": f"「{label(remote)}」は他のユーザーが更新しましたが、ローカルで削除済みのため削除します。",
                    })
                continue
            local = local_map.get(rid)
            if local is None or rid not in dirty_ids:
                merged.append({c: remote.get(c) for c in columns})
                continue
            row: Dict[str, Any] = {self._meta_id_column: rid}
            for col in value_cols:
                lv, rv = local.get(col), remote.get(col)
                ln, rn = _norm_value(col, lv), _norm_value(col, rv)
                bn = base.get(col) if base is not None else rn
                if ln == bn:
                    row[col] = rv
                elif rn == bn or ln == rn:
                    row[col] = lv
                else:
                    row[col] = lv
                    conflicts.append({
                        "type": "field",
                        "task": label(local),
                        "column": col,
                        "local": ln,
                        "remote": rn,
                        "message": (
                            f"「{label(local)}」の {col} は他のユーザーも変更していました"
                            f"（他: {rn if rn is not None else '空'} → ローカルの値を採用）。"
                        ),
                    })
            merged.append(row)

        for local in local_records:
            rid = str(local[self._meta_id_column])
            if rid in remote_map or rid in deleted_ids:
                continue
            if rid in base_rows and rid not in dirty_ids:
                # 他のユーザーが削除し、ローカルでは未編集 → 削除を受け入れる
                continue
            if rid in base_rows:
                conflicts.append({
                    "type": "modified_locally_deleted_remotely",
                    "task": label(local),
                    "message": f"「{label(local)}」は他のユーザーが削除しましたが、ローカルで編集中のため残します。",
                })
            merged.append({c: local.get(c) for c in columns})

        # 親タスクが (他ユーザー or ローカルで) 削除され、子だけが残った場合は最上位へ移す
        merged_ids = {str(r[self._meta_id_column]) for r in merged}
        for row in merged:
            parent = row.get(META_PARENT_COLUMN)
            if _is_missing(parent) or str(parent).strip() in merged_ids:
                continue
            row[META_PARENT_COLUMN] = None
            conflicts.append({
                "type": "orphaned",
                "task": label(row),
                "message": f"「{label(row)}」の親タスクが削除されたため、最上位に移動しました。",
            })

        merged_df = pd.DataFrame(merged, columns=columns) if merged else pd.DataFrame(columns=columns)
        return merged_df, conflicts

    # ------------------------------------------------------------------ #
    # ID 永続化 (初回のみ)
    # ------------------------------------------------------------------ #
    def _persist_row_ids_to_workbook(self, df: pd.DataFrame) -> Optional[float]:
        """ID 列が無い Excel に ID を書き込む。失敗しても読み込み自体は継続する。"""
        sheet_name = self._sheet_name
        if not sheet_name:
            return None
        if not self._file_lock.acquire(timeout=2.0):
            return None
        wb = None
        try:
            wb = load_workbook(self.excel_path)
            if sheet_name not in wb.sheetnames:
                return None
            ws = wb[sheet_name]
            header_row = list(next(ws.iter_rows(min_row=1, max_row=1, values_only=True), ()))
            if self._meta_id_column in header_row:
                return None
            id_col_idx = len(header_row) + 1 if header_row else 1
            ws.cell(row=1, column=id_col_idx, value=self._meta_id_column)
            ws.column_dimensions[get_column_letter(id_col_idx)].hidden = True
            task_col_idx = header_row.index("タスク") + 1 if "タスク" in header_row else None
            id_values = [
                str(v) for v in df[self._meta_id_column].tolist()
                if not str(v).startswith(_LEGACY_GROUP_PREFIX)
            ]
            id_index = 0
            for row_idx in range(2, ws.max_row + 1):
                if id_index >= len(id_values):
                    break
                if task_col_idx is not None:
                    cell_value = ws.cell(row=row_idx, column=task_col_idx).value
                    if _is_missing(cell_value):
                        continue
                ws.cell(row=row_idx, column=id_col_idx).value = id_values[id_index]
                id_index += 1
            self._atomic_save(wb)
            return self._get_file_mtime()
        except Exception as exc:  # 使用中などで書けなくても致命的ではない
            print(f"[kanban] ID 列を書き込めませんでした（次回保存時に書き込みます）: {exc}")
            return None
        finally:
            if wb is not None:
                try:
                    wb.close()
                except Exception:
                    pass
            self._file_lock.release()

    # ------------------------------------------------------------------ #
    # 補助
    # ------------------------------------------------------------------ #
    def _assign_no(self, row_id: str) -> int:
        no = self._no_by_id.get(row_id)
        if no is None:
            no = self._next_no
            self._no_by_id[row_id] = no
            self._next_no += 1
        return no

    def _get_file_mtime(self) -> Optional[float]:
        try:
            return self.excel_path.stat().st_mtime
        except OSError:
            return None

    def get_last_saved_markers(self) -> Tuple[Optional[dt.datetime], Optional[float]]:
        with self._lock:
            return self._last_saved_at, self._last_saved_mtime

    def has_unsaved_changes(self) -> bool:
        with self._lock:
            return bool(self._dirty_row_ids or self._deleted_row_ids or self._validations_dirty)

    def get_last_conflicts(self) -> List[Dict[str, Any]]:
        with self._lock:
            return [dict(c) for c in self._last_conflicts]

    def _rebuild_statuses(self) -> None:
        present = [
            str(s).strip() for s in self._df["ステータス"].tolist() if not _is_missing(s)
        ]
        base = list(self._validations.get("ステータス") or [])
        if base:
            merged = base + [s for s in dict.fromkeys(present) if s not in base]
        else:
            merged = list(dict.fromkeys(present + DEFAULT_STATUSES))
        self._statuses = merged

    # 互換用
    def _rebuild_statuses_from_df(self, df: pd.DataFrame | None = None):
        self._rebuild_statuses()

    def _extract_validations(self, wb, ws) -> Dict[str, List[str]]:
        validations: Dict[str, List[str]] = {}
        dv_list = getattr(ws, "data_validations", None)
        if not dv_list:
            return validations
        header_map: Dict[int, str] = {}
        for cell in next(ws.iter_rows(min_row=1, max_row=1), ()):
            if isinstance(cell.value, str):
                header_map[cell.column] = cell.value.strip()
        for dv in getattr(dv_list, "dataValidation", []) or []:
            if dv.type != "list":
                continue
            try:
                values = self._resolve_validation_values(wb, ws, dv)
            except Exception:
                continue
            if not values:
                continue
            try:
                ranges = [str(r) for r in dv.sqref.ranges] if dv.sqref else []
            except Exception:
                ranges = []
            for cell_range in ranges:
                try:
                    min_col, _min_row, max_col, _max_row = range_boundaries(cell_range)
                except Exception:
                    continue
                for col_idx in range(min_col or 1, (max_col or min_col or 1) + 1):
                    header = header_map.get(col_idx)
                    if header in TASK_COLUMNS:
                        validations[header] = list(values)
        return validations

    def _resolve_validation_values(self, wb, ws, dv) -> List[str]:
        formula = (dv.formula1 or "").strip()
        if not formula:
            return []
        if formula.startswith('"') and formula.endswith('"'):
            content = formula[1:-1]
            parts = [p.replace('""', '"').strip() for p in content.split(",")]
            return [p for p in parts if p]
        target = formula[1:] if formula.startswith("=") else formula
        sheet_name = ws.title
        if "!" in target:
            sheet_part, range_part = target.rsplit("!", 1)
            sheet_name = sheet_part.strip()
            if sheet_name.startswith("'") and sheet_name.endswith("'"):
                sheet_name = sheet_name[1:-1].replace("''", "'")
        else:
            range_part = target
        range_part = range_part.replace("$", "").strip()
        if sheet_name not in wb.sheetnames:
            return []
        target_ws = wb[sheet_name]
        values: List[str] = []
        cells = target_ws[range_part]
        if not isinstance(cells, tuple):
            cells = ((cells,),)
        for row in cells:
            row_cells = row if isinstance(row, (list, tuple)) else (row,)
            for cell in row_cells:
                if cell.value is None:
                    continue
                text = str(cell.value).strip()
                if text and text not in values:
                    values.append(text)
        return values

    def _to_excel_value(self, col_name: str, value: Any):
        if _is_missing(value):
            return None
        if isinstance(value, pd.Timestamp):
            value = value.to_pydatetime()
        if col_name == "期限":
            coerced = self._coerce_date(value)
            return coerced
        if isinstance(value, (dt.datetime, dt.date)):
            return value
        if isinstance(value, str):
            return sanitize_text_for_excel(value)
        if hasattr(value, "item"):
            try:
                return value.item()
            except Exception:
                pass
        return value

    def _build_validation_formula(self, values: List[str]) -> str:
        escaped = [v.replace('"', '""') for v in values]
        return '"' + ",".join(escaped) + '"'

    # ------------------------------------------------------------------ #
    # 公開 API
    # ------------------------------------------------------------------ #
    def _tree(self, df: Optional[pd.DataFrame] = None) -> WbsTree:
        df = self._df if df is None else df
        if len(df) == 0:
            return build_tree([], [], [])
        parents = df[META_PARENT_COLUMN].tolist() if META_PARENT_COLUMN in df.columns else [None] * len(df)
        orders = df[META_ORDER_COLUMN].tolist() if META_ORDER_COLUMN in df.columns else [None] * len(df)
        return build_tree(df[self._meta_id_column].astype(str).tolist(), parents, orders)

    def get_tasks(self) -> List[Dict[str, Any]]:
        """タスクを WBS の表示順 (深さ優先) で返す。"""
        with self._lock:
            tree = self._tree()
            positions = {rid: pos for pos, rid in enumerate(tree.ids)}
            return [
                self._format_row(positions[rid], self._df.iloc[positions[rid]], tree)
                for rid in tree.order
            ]

    def get_statuses(self) -> List[str]:
        with self._lock:
            return list(self._statuses)

    def get_validations(self) -> Dict[str, List[str]]:
        with self._lock:
            return {k: list(v) for k, v in self._validations.items()}

    def get_state_snapshot(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "tasks": self.get_tasks(),
                "statuses": self.get_statuses(),
                "validations": self.get_validations(),
                "dirty": self.has_unsaved_changes(),
                "conflicts": self.get_last_conflicts(),
                "conflictCopies": [str(p) for p in self.find_conflict_copies()],
            }

    def set_validations(self, mapping: Dict[str, List[Any]]):
        with self._lock:
            cleaned: Dict[str, List[str]] = {}
            for col in TASK_COLUMNS:
                raw_values = (mapping or {}).get(col)
                if not raw_values:
                    continue
                values: List[str] = []
                for value in raw_values:
                    text = str(value or "").strip()
                    if text and text not in values:
                        values.append(text)
                if values:
                    cleaned[col] = values
            merged: Dict[str, List[str]] = {
                key: list(values) for key, values in DEFAULT_VALIDATIONS.items()
            }
            merged.update(cleaned)
            self._validations = merged
            self._validations_dirty = True
            self._rebuild_statuses()

    def _format_row(self, idx: int, row: pd.Series, tree: Optional[WbsTree] = None) -> Dict[str, Any]:
        def text(col: str) -> str:
            value = row.get(col)
            return "" if _is_missing(value) else str(value)

        row_id = str(row.get(self._meta_id_column) or "")
        if tree is None:
            tree = self._tree()
        return {
            "No": self._assign_no(row_id) if row_id else int(idx + 1),
            "id": row_id,
            "parentId": tree.parent.get(row_id, ""),
            "order": tree.sort_key.get(row_id, 0.0),
            "wbs": tree.wbs.get(row_id, ""),
            "level": tree.level.get(row_id, 0),
            "childCount": len(tree.children.get(row_id, [])),
            "ステータス": text("ステータス").strip(),
            "タスク": text("タスク").strip(),
            "担当者": text("担当者").strip(),
            "優先度": format_priority(row.get("優先度")) if not _is_missing(row.get("優先度")) else "",
            "期限": to_iso_date_str(row.get("期限")) if not _is_missing(row.get("期限")) else "",
            "備考": text("備考"),
        }

    def _resolve_row_index(self, no_value: Any) -> int:
        """画面の No (セッション内で不変) または行 ID から DataFrame の位置を返す。"""
        ids = self._df[self._meta_id_column].astype(str).tolist() if len(self._df) else []
        if isinstance(no_value, str) and no_value.strip() and not no_value.strip().isdigit():
            key = no_value.strip()
            if key in ids:
                return ids.index(key)
            raise KeyError("指定したタスクが見つかりません（他のユーザーにより削除された可能性があります）。")
        try:
            no = int(no_value)
        except (TypeError, ValueError):
            raise KeyError(f"No={no_value} は存在しません。")
        for pos, rid in enumerate(ids):
            if self._no_by_id.get(rid) == no:
                return pos
        raise KeyError("指定したタスクが見つかりません（他のユーザーにより削除された可能性があります）。")

    def _resolve_row_id(self, ref: Any) -> str:
        """No / 行 ID / タスク dict を行 ID に変換する。空・0 はルート ("")。"""
        if isinstance(ref, dict):
            ref = ref.get("id") or ref.get("No")
        if ref is None or (isinstance(ref, str) and not ref.strip()):
            return ""
        if isinstance(ref, (int, float)) and not isinstance(ref, bool) and int(ref) == 0:
            return ""
        pos = self._resolve_row_index(ref)
        return str(self._df.iloc[pos][self._meta_id_column])

    def _position_of(self, row_id: str) -> int:
        ids = self._df[self._meta_id_column].astype(str).tolist()
        try:
            return ids.index(row_id)
        except ValueError:
            raise KeyError("指定したタスクが見つかりません（他のユーザーにより削除された可能性があります）。")

    def _set_cell(self, row_id: str, column: str, value: Any) -> None:
        if column not in self._df.columns:
            self._df[column] = None
        if self._df[column].dtype != object:
            self._df[column] = self._df[column].astype(object)
        row_index = self._df.index[self._position_of(row_id)]
        self._df.at[row_index, column] = value
        self._dirty_row_ids.add(row_id)
        self._deleted_row_ids.discard(row_id)

    def _place_node(self, row_id: str, parent_id: str, before_id: str = "") -> None:
        """row_id を parent_id の子として before_id の直前 (省略時は末尾) に置く。"""
        parent_id = parent_id or ""
        if parent_id == row_id:
            raise ValueError("タスクを自分自身の配下には移動できません。")
        tree = self._tree()
        if parent_id and parent_id not in tree.parent:
            raise KeyError("移動先の親タスクが見つかりません。")
        if parent_id and tree.is_ancestor(row_id, parent_id):
            raise ValueError("タスクを自分の配下のタスクの下には移動できません。")

        siblings = [s for s in tree.children.get(parent_id, []) if s != row_id]
        keys = [tree.sort_key[s] for s in siblings]
        if needs_renumber(keys):
            # Excel で直接追加された行など並び順が重複している場合のみ振り直す
            for i, sid in enumerate(siblings, start=1):
                self._set_cell(sid, META_ORDER_COLUMN, float(i))
            keys = [float(i) for i in range(1, len(siblings) + 1)]
        index = siblings.index(before_id) if before_id and before_id in siblings else len(siblings)
        prev_key = keys[index - 1] if index > 0 else None
        next_key = keys[index] if index < len(keys) else None
        self._set_cell(row_id, META_PARENT_COLUMN, parent_id or None)
        self._set_cell(row_id, META_ORDER_COLUMN, order_between(prev_key, next_key))

    def _ensure_status_registered(self, name: str):
        name = name.strip()
        if name and name not in self._statuses:
            self._statuses.append(name)

    def add_task(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        with self._lock:
            task = dict(payload or {})
            title = str(task.get("タスク", "") or "").strip()
            if not title:
                raise ValueError("タスクは必須項目です。")
            due = from_iso_date_str(task.get("期限", "") or "")
            parent_id = self._resolve_row_id(task.get("parentId"))
            before_id = self._resolve_row_id(task.get("beforeId")) if task.get("beforeId") else ""
            row = {
                "ステータス": str(task.get("ステータス", "") or "").strip(),
                "タスク": title,
                "担当者": str(task.get("担当者", "") or "").strip(),
                "優先度": normalize_priority(task.get("優先度")),
                "期限": None if due is pd.NaT else due,
                "備考": str(task.get("備考", "") or ""),
            }
            self._df = self._ensure_meta_columns(self._df)
            full_row = {col: None for col in self._df.columns}
            full_row.update(row)
            row_id = self._generate_row_id()
            full_row[self._meta_id_column] = row_id
            self._df = pd.concat(
                [self._df, pd.DataFrame([full_row], columns=self._df.columns, dtype=object)],
                ignore_index=True,
            )
            self._ensure_status_registered(row["ステータス"])
            self._dirty_row_ids.add(row_id)
            self._deleted_row_ids.discard(row_id)
            self._place_node(row_id, parent_id, before_id)
            new_index = self._position_of(row_id)
            return self._format_row(new_index, self._df.iloc[new_index])

    def update_task(self, no_value: Any, patch: Dict[str, Any]) -> Dict[str, Any]:
        with self._lock:
            patch = patch or {}
            i = self._resolve_row_index(no_value)
            row_index = self._df.index[i]
            updates: Dict[str, Any] = {}
            for col in ("ステータス", "担当者"):
                if col in patch:
                    updates[col] = str(patch[col] or "").strip()
            if "タスク" in patch:
                title = str(patch["タスク"] or "").strip()
                if not title:
                    raise ValueError("タスクは必須項目です。")
                updates["タスク"] = title
            if "優先度" in patch:
                updates["優先度"] = normalize_priority(patch["優先度"])
            if "期限" in patch:
                due = from_iso_date_str(patch["期限"] or "")
                updates["期限"] = None if due is pd.NaT else due
            if "備考" in patch:
                updates["備考"] = str(patch["備考"] or "")
            if "ステータス" in updates:
                self._ensure_status_registered(updates["ステータス"])
            for column, value in updates.items():
                if self._df[column].dtype != object:
                    self._df[column] = self._df[column].astype(object)
                self._df.at[row_index, column] = value
            row_id = str(self._df.at[row_index, self._meta_id_column])
            self._dirty_row_ids.add(row_id)
            self._deleted_row_ids.discard(row_id)
            if "parentId" in patch:
                new_parent = self._resolve_row_id(patch.get("parentId"))
                before_id = self._resolve_row_id(patch.get("beforeId")) if patch.get("beforeId") else ""
                if new_parent != self._tree().parent.get(row_id, "") or before_id:
                    self._place_node(row_id, new_parent, before_id)
            pos = self._position_of(row_id)
            return self._format_row(pos, self._df.iloc[pos])

    def move_task(self, no_value: Any, new_status: str) -> Dict[str, Any]:
        return self.update_task(no_value, {"ステータス": new_status})

    # ------------------------------------------------------------------ #
    # WBS 構造の操作
    # ------------------------------------------------------------------ #
    def move_task_node(self, no_value: Any, parent: Any = None, before: Any = None) -> Dict[str, Any]:
        """タスクを別の親の下 (parent 空ならルート) の before の直前 (省略時は末尾) に移動する。"""
        with self._lock:
            row_id = self._resolve_row_id(no_value)
            if not row_id:
                raise KeyError("移動するタスクを指定してください。")
            parent_id = self._resolve_row_id(parent)
            before_id = self._resolve_row_id(before) if before not in (None, "") else ""
            self._place_node(row_id, parent_id, before_id)
            pos = self._position_of(row_id)
            return self._format_row(pos, self._df.iloc[pos])

    def indent_task(self, no_value: Any) -> Dict[str, Any]:
        """直前の兄弟タスクの子にする (一段下げる)。"""
        with self._lock:
            row_id = self._resolve_row_id(no_value)
            siblings = self._tree().siblings(row_id)
            idx = siblings.index(row_id)
            if idx == 0:
                raise ValueError("直前に同じ階層のタスクが無いため、一段下げられません。")
            return self.move_task_node(row_id, siblings[idx - 1], None)

    def outdent_task(self, no_value: Any) -> Dict[str, Any]:
        """親タスクの直後に移す (一段上げる)。"""
        with self._lock:
            row_id = self._resolve_row_id(no_value)
            tree = self._tree()
            parent_id = tree.parent.get(row_id, "")
            if not parent_id:
                raise ValueError("最上位のタスクはこれ以上上げられません。")
            grand = tree.parent.get(parent_id, "")
            uncles = tree.children.get(grand, [])
            idx = uncles.index(parent_id)
            before = uncles[idx + 1] if idx + 1 < len(uncles) else None
            return self.move_task_node(row_id, grand, before)

    def get_subtree_ids(self, no_value: Any) -> List[str]:
        with self._lock:
            row_id = self._resolve_row_id(no_value)
            return [row_id] + self._tree().descendants(row_id)

    def delete_task(self, no_value: Any) -> bool:
        """タスクを配下のタスクごと削除する。"""
        with self._lock:
            try:
                row_id = self._resolve_row_id(no_value)
            except KeyError:
                return False
            if not row_id:
                return False
            targets = set([row_id] + self._tree().descendants(row_id))
            mask = self._df[self._meta_id_column].astype(str).isin(targets)
            self._df = self._df[~mask].reset_index(drop=True)
            for rid in targets:
                self._dirty_row_ids.discard(rid)
                if rid in self._base_rows:
                    self._deleted_row_ids.add(rid)
            return True

    # ------------------------------------------------------------------ #
    # 保存
    # ------------------------------------------------------------------ #
    def _rotate_backups(self) -> None:
        pattern = f"{self.excel_path.stem}.bak_*{self.excel_path.suffix}"
        try:
            backups = sorted(self.excel_path.parent.glob(pattern), key=lambda p: p.stat().st_mtime)
        except OSError:
            return
        while len(backups) > MAX_BACKUP_COUNT:
            try:
                backups[0].unlink()
            except OSError:
                pass
            backups.pop(0)

    def _backup_current_file(self) -> Optional[Path]:
        if not self.excel_path.exists():
            return None
        ts = dt.datetime.now().strftime("%Y%m%d_%H%M%S")
        backup_path = self.excel_path.with_name(
            f"{self.excel_path.stem}.bak_{ts}{self.excel_path.suffix}"
        )
        n = 1
        while backup_path.exists():
            backup_path = self.excel_path.with_name(
                f"{self.excel_path.stem}.bak_{ts}_{n}{self.excel_path.suffix}"
            )
            n += 1
        try:
            shutil.copy2(self.excel_path, backup_path)
        except OSError as exc:
            print(f"[kanban] バックアップを作成できませんでした: {exc}")
            return None
        self._rotate_backups()
        return backup_path

    def _atomic_save(self, wb) -> None:
        tmp_path = self.excel_path.with_name(
            f"{self.excel_path.stem}.tmp_{uuid.uuid4().hex[:8]}{self.excel_path.suffix}"
        )
        try:
            wb.save(tmp_path)
            last_exc: Optional[Exception] = None
            for attempt in range(WRITE_RETRY_COUNT):
                try:
                    os.replace(tmp_path, self.excel_path)
                    return
                except PermissionError as exc:
                    last_exc = exc
                    time.sleep(WRITE_RETRY_DELAY * (attempt + 1))
            raise ExcelAccessError(
                "Excel ファイルに書き込めませんでした。"
                "Excel で開いている人がいるか、同期ツールが使用中の可能性があります。"
                "しばらくしてから再度保存してください。\n"
                f"{self.excel_path}\n({last_exc})"
            ) from last_exc
        finally:
            if tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass

    def save_excel(self) -> str:
        """保存してファイルパスを返す (後方互換)。詳細は save_excel_detailed を参照。"""
        return self.save_excel_detailed()["path"]

    def save_excel_detailed(self) -> Dict[str, Any]:
        with self._lock:
            if not self._file_lock.acquire():
                raise ExcelAccessError(
                    "他の利用者が保存中のため保存できませんでした"
                    f"（{self._file_lock.describe_owner()}）。少し待ってから再度保存してください。"
                )
            try:
                return self._save_locked()
            finally:
                self._file_lock.release()

    def _save_locked(self) -> Dict[str, Any]:
        conflicts: List[Dict[str, Any]] = []
        remote_changes = 0
        exists = self.excel_path.exists()
        if exists:
            # 直前に他ユーザーが保存した内容とマージしてから書き込む
            remote_df, sheet_name, remote_validations, _ = self._read_workbook_state(
                allow_create_sheet=True
            )
            self._sheet_name = sheet_name
            if not self._validations_dirty:
                self._validations = remote_validations
            remote_rows = {
                str(r[self._meta_id_column]): _norm_row(r, self._base_columns)
                for r in remote_df.to_dict("records")
            }
            remote_changes = sum(
                1
                for rid in set(remote_rows) | set(self._base_rows)
                if remote_rows.get(rid) != self._base_rows.get(rid)
            )
            merged_df, conflicts = self._three_way_merge(remote_df)
        else:
            merged_df = self._ensure_row_ids(self._df)

        wb = None
        try:
            if exists:
                wb = load_workbook(self.excel_path, keep_vba=self.excel_path.suffix.lower() == ".xlsm")
            else:
                self.excel_path.parent.mkdir(parents=True, exist_ok=True)
                wb = Workbook()
                wb.active.title = self._sheet_name or "Sheet1"
            if not self._sheet_name:
                self._sheet_name = wb.sheetnames[0]
            if self._sheet_name not in wb.sheetnames:
                ws = wb.create_sheet(title=self._sheet_name)
            else:
                ws = wb[self._sheet_name]
            self._write_sheet(ws, merged_df)
            backup = self._backup_current_file()
            self._atomic_save(wb)
        except ExcelAccessError:
            raise
        except PermissionError as exc:
            raise ExcelAccessError(
                f"Excel ファイルに書き込めませんでした（使用中の可能性があります）: {exc}"
            ) from exc
        finally:
            if wb is not None:
                try:
                    wb.close()
                except Exception:
                    pass

        self._last_saved_at = dt.datetime.now()
        self._last_saved_mtime = self._get_file_mtime()
        self._last_loaded_mtime = self._last_saved_mtime
        self._deleted_row_ids.clear()
        self._validations_dirty = False
        self._apply_synced_state(merged_df, merged_df)
        self._rebuild_statuses()
        self._last_conflicts = conflicts
        return {
            "ok": True,
            "path": str(self.excel_path.resolve()),
            "backup": str(backup) if backup else "",
            "conflicts": conflicts,
            "remoteChanges": remote_changes,
        }

    def _write_sheet(self, ws, df: pd.DataFrame) -> None:
        """WBS の表示順で書き出す。

        先頭に WBS 番号列、タスク名は階層に応じてインデントし、行のアウトライン
        (グループ化) も設定するので、Excel 上でも階層の折りたたみができる。
        """
        extra_columns = [
            c for c in df.columns if c not in DATA_COLUMNS and c != self._meta_id_column
        ]
        ordered_columns = TASK_COLUMNS + extra_columns + HIDDEN_META_COLUMNS
        tree = self._tree(df)
        df = df.reindex(columns=ordered_columns)
        positions = {rid: pos for pos, rid in enumerate(tree.ids)}
        excel_columns = [WBS_COLUMN] + ordered_columns

        if ws.max_row >= 1:
            ws.delete_rows(1, ws.max_row)
        for dim in list(ws.row_dimensions.values()):
            dim.outline_level = 0
            dim.hidden = False
        ws.sheet_properties.outlinePr = Outline(summaryBelow=False, summaryRight=True)
        ws.append(excel_columns)
        for idx, col_name in enumerate(excel_columns, start=1):
            if col_name in HIDDEN_META_COLUMNS:
                ws.column_dimensions[get_column_letter(idx)].hidden = True
        task_col_idx = excel_columns.index("タスク") + 1
        for row_num, rid in enumerate(tree.order, start=2):
            row = df.iloc[positions[rid]].tolist()
            values: List[Any] = [tree.wbs.get(rid, "")]
            for col_name, value in zip(ordered_columns, row):
                values.append(self._to_excel_value(col_name, value))
            ws.append(values)
            ws.cell(row=row_num, column=1).number_format = "@"
            level = tree.level.get(rid, 0)
            if level:
                ws.cell(row=row_num, column=task_col_idx).alignment = Alignment(
                    indent=min(level, _EXCEL_MAX_INDENT)
                )
                ws.row_dimensions[row_num].outline_level = min(level, _EXCEL_MAX_OUTLINE_LEVEL)

        due_col_idx = excel_columns.index("期限") + 1
        for (cell,) in ws.iter_rows(min_row=2, max_row=ws.max_row, min_col=due_col_idx, max_col=due_col_idx):
            cell.number_format = "yyyy/mm/dd"

        if ws.data_validations is not None:
            ws.data_validations.dataValidation = []
        for col_name, values in self._validations.items():
            if col_name not in TASK_COLUMNS or not values:
                continue
            col_letter = get_column_letter(excel_columns.index(col_name) + 1)
            formula = self._build_validation_formula(values)
            if len(formula) > 255:
                # Excel の直接入力リストは 255 文字が上限。超える場合は設定しない
                continue
            dv = DataValidation(type="list", formula1=formula, allow_blank=True, showDropDown=False)
            dv.add(f"${col_letter}$2:${col_letter}$1048576")
            ws.add_data_validation(dv)

    # ------------------------------------------------------------------ #
    # クラウド同期の競合コピー
    # ------------------------------------------------------------------ #
    def find_conflict_copies(self) -> List[Path]:
        """同期ツールが作成した競合コピーらしきファイルを列挙する。

        例: ``task-PC名.xlsx`` (OneDrive), ``task (xxx's conflicted copy).xlsx`` (Dropbox),
        ``task (1).xlsx`` (Google Drive)。誤検出を避けるため ID 列を含むものだけを対象にする。
        """
        stem = self.excel_path.stem
        suffix = self.excel_path.suffix
        results: List[Path] = []
        try:
            candidates = list(self.excel_path.parent.iterdir())
        except OSError:
            return results
        for path in candidates:
            name = path.name
            if path == self.excel_path or not path.is_file():
                continue
            if name.startswith("~$") or path.suffix.lower() != suffix.lower():
                continue
            if any(marker in name for marker in _INTERNAL_MARKERS):
                continue
            if not name.startswith(stem) or len(path.stem) <= len(stem):
                continue
            if path.stem[len(stem)] not in " -_(（":
                continue
            if str(path) in self._ignored_conflict_copies:
                continue
            if self._looks_like_kanban_file(path):
                results.append(path)
        return sorted(results)

    def _looks_like_kanban_file(self, path: Path) -> bool:
        try:
            wb = load_workbook(path, read_only=True)
        except Exception:
            return False
        try:
            for ws in wb.worksheets:
                header = next(ws.iter_rows(min_row=1, max_row=1, values_only=True), ())
                if self._meta_id_column in header and "タスク" in header:
                    return True
            return False
        finally:
            try:
                wb.close()
            except Exception:
                pass

    def ignore_conflict_copies(self, paths: Iterable[str]) -> None:
        with self._lock:
            self._ignored_conflict_copies.update(str(p) for p in paths)

    def merge_conflict_copies(self, paths: Optional[Iterable[str]] = None) -> Dict[str, Any]:
        """競合コピーを取り込み、保存し、取り込んだファイルを *.merged_* に改名する。

        競合コピーとは共通の祖先が分からないため、安全側に倒して
        「現在の Excel に無い行 (競合コピー側で追加された行)」だけを追加する。
        両方に存在して内容が異なる行は競合として報告し、値は改名後のファイルに残す。
        """
        with self._lock:
            targets = [Path(p) for p in paths] if paths else self.find_conflict_copies()
            merged_files: List[str] = []
            conflicts: List[Dict[str, Any]] = []
            added = 0
            for path in targets:
                if not path.exists():
                    continue
                other_df, _, _, _ = self._read_workbook_state(path)
                current = {
                    str(r[self._meta_id_column]): r for r in self._df.to_dict("records")
                }
                compare_cols = list(DATA_COLUMNS)
                new_rows = []
                for row in other_df.to_dict("records"):
                    rid = str(row[self._meta_id_column])
                    if rid in self._deleted_row_ids:
                        continue
                    mine = current.get(rid)
                    if mine is None:
                        if rid in self._base_rows:
                            continue  # ローカルで削除済み
                        new_rows.append(row)
                        continue
                    if _norm_row(mine, compare_cols) != _norm_row(row, compare_cols):
                        title = str(mine.get("タスク") or "(無題)")
                        conflicts.append({
                            "type": "conflict_copy",
                            "task": title,
                            "message": (
                                f"「{title}」は競合コピー ({path.name}) と内容が異なります。"
                                "現在の内容を維持しました。"
                            ),
                        })
                if new_rows:
                    columns = list(
                        dict.fromkeys(list(self._df.columns) + [c for c in other_df.columns])
                    )
                    addition = pd.DataFrame(new_rows, columns=columns, dtype=object)
                    self._df = pd.concat(
                        [self._df.reindex(columns=columns), addition], ignore_index=True
                    )
                    for row in new_rows:
                        rid = str(row[self._meta_id_column])
                        self._dirty_row_ids.add(rid)
                        self._assign_no(rid)
                    added += len(new_rows)
                merged_files.append(str(path))

            result: Dict[str, Any] = {
                "ok": True,
                "merged": merged_files,
                "added": added,
                "conflicts": conflicts,
            }
            if merged_files:
                save_info = self.save_excel_detailed()
                result.update({"path": save_info["path"], "backup": save_info["backup"]})
                result["conflicts"] = conflicts + list(save_info.get("conflicts") or [])
                ts = dt.datetime.now().strftime("%Y%m%d_%H%M%S")
                for path_str in merged_files:
                    path = Path(path_str)
                    try:
                        path.rename(path.with_name(f"{path.stem}.merged_{ts}{path.suffix}"))
                    except OSError as exc:
                        print(f"[kanban] 競合コピーの改名に失敗しました: {exc}")
                        self._ignored_conflict_copies.add(path_str)
            return result
