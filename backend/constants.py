# -*- coding: utf-8 -*-
from __future__ import annotations

from typing import Dict, List

# 画面・Excel に表示する列 (Excel 上の必須列)
TASK_COLUMNS = [
    "ステータス",
    "タスク",
    "担当者",
    "優先度",
    "期限",
    "備考",
]

META_ID_COLUMN = "__kanban_id"
# 親タスクの __kanban_id (空ならルート = WBS の最上位)
META_PARENT_COLUMN = "__kanban_parent"
# 兄弟間の並び順 (数値)。並べ替えはこの 1 セルの変更だけで表せるので 3-way マージと相性が良い
META_ORDER_COLUMN = "__kanban_order"

# 階層構造を表す列 (値としてマージ対象)
STRUCTURE_COLUMNS = [META_PARENT_COLUMN, META_ORDER_COLUMN]
# DataFrame 上でマージ・比較の対象となる列
DATA_COLUMNS = TASK_COLUMNS + STRUCTURE_COLUMNS
HIDDEN_META_COLUMNS = [META_PARENT_COLUMN, META_ORDER_COLUMN, META_ID_COLUMN]

# Excel の先頭に出力する WBS 番号列 (1, 1.1, 1.1.2 ...)。表示用の派生値で、読み込み時は
# ID を持たない (Excel で直接追加された) 行の親を推定するためにだけ使う。
WBS_COLUMN = "WBS"
# 旧形式 (大分類 / 中分類) の列。読み込み時に親タスクへ自動変換する
LEGACY_CATEGORY_COLUMNS = ["大分類", "中分類"]

DEFAULT_STATUSES = ["未着手", "進行中", "完了", "保留"]
DEFAULT_PRIORITY_LEVELS = ["高", "中", "低"]
DEFAULT_VALIDATIONS: Dict[str, List[str]] = {
    "ステータス": list(DEFAULT_STATUSES),
    "優先度": list(DEFAULT_PRIORITY_LEVELS),
}
COMPLETED_STATUSES = {"完了", "完了済み", "完了済", "done", "completed"}
