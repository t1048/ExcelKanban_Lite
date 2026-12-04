# -*- coding: utf-8 -*-
"""WBS (タスクの入れ子構造) を扱う純粋関数群。

各タスクは「親タスクの ID」と「兄弟内の並び順」だけを持ち、WBS 番号・階層の深さ・
表示順はここで毎回導出する。導出値を保存しないことで、複数人が別々に構造を変えても
3-way マージで矛盾が生じにくい (親 ID / 並び順の 1 セル単位でマージされる)。

マージの結果として親が存在しない・循環している等の不整合が生じても、
該当タスクを最上位に置いて必ず木として表示できるようにする。
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, List, Optional, Sequence


def parse_order(value: Any) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if math.isnan(num) or math.isinf(num):
        return None
    return num


def _text(value: Any) -> str:
    if value is None:
        return ""
    try:
        if value != value:  # NaN
            return ""
    except Exception:
        pass
    return str(value).strip()


@dataclass
class WbsTree:
    ids: List[str]                                  # 入力順
    parent: Dict[str, str]                          # 実効的な親 ID ("" はルート)
    children: Dict[str, List[str]]                  # 親 ID → 並び順どおりの子 ID ("" はルート)
    sort_key: Dict[str, float]                      # 兄弟内の実効的な並び順キー
    order: List[str] = field(default_factory=list)  # 深さ優先の表示順
    wbs: Dict[str, str] = field(default_factory=dict)
    level: Dict[str, int] = field(default_factory=dict)

    def descendants(self, node_id: str) -> List[str]:
        result: List[str] = []
        stack = list(reversed(self.children.get(node_id, [])))
        while stack:
            cur = stack.pop()
            result.append(cur)
            stack.extend(reversed(self.children.get(cur, [])))
        return result

    def is_ancestor(self, ancestor_id: str, node_id: str) -> bool:
        cur = self.parent.get(node_id, "")
        seen = set()
        while cur and cur not in seen:
            if cur == ancestor_id:
                return True
            seen.add(cur)
            cur = self.parent.get(cur, "")
        return False

    def siblings(self, node_id: str) -> List[str]:
        return list(self.children.get(self.parent.get(node_id, ""), []))


def build_tree(
    ids: Sequence[str],
    parents: Sequence[Any],
    orders: Sequence[Any],
) -> WbsTree:
    """ID / 親 ID / 並び順の列から木を組み立てる。

    * 親が見つからない・自分自身・循環 → ルートに置く
    * 並び順が無い行は、入力順で直前の兄弟の直後に並ぶ
    """
    id_list = [str(i) for i in ids]
    id_set = set(id_list)
    raw_parent: Dict[str, str] = {}
    for rid, p in zip(id_list, parents):
        pid = _text(p)
        raw_parent[rid] = pid if pid in id_set and pid != rid else ""

    # 循環を断ち切る (入力順に処理し、循環を作る最初のノードをルートへ)
    parent: Dict[str, str] = {}
    for rid in id_list:
        parent[rid] = raw_parent[rid]
    for rid in id_list:
        seen = {rid}
        cur = parent[rid]
        while cur:
            if cur in seen:
                parent[rid] = ""
                break
            seen.add(cur)
            cur = parent[cur]

    grouped: Dict[str, List[int]] = {}
    for pos, rid in enumerate(id_list):
        grouped.setdefault(parent[rid], []).append(pos)

    sort_key: Dict[str, float] = {}
    children: Dict[str, List[str]] = {}
    for pid, positions in grouped.items():
        last = None
        keyed = []
        for pos in positions:
            rid = id_list[pos]
            num = parse_order(orders[pos])
            if num is None:
                num = last if last is not None else 0.0
            last = num
            sort_key[rid] = num
            keyed.append((num, pos, rid))
        keyed.sort(key=lambda item: (item[0], item[1]))
        children[pid] = [rid for _, _, rid in keyed]

    tree = WbsTree(ids=id_list, parent=parent, children=children, sort_key=sort_key)

    def walk(node: str, prefix: str, depth: int) -> None:
        for idx, child in enumerate(children.get(node, []), start=1):
            number = f"{prefix}.{idx}" if prefix else str(idx)
            tree.order.append(child)
            tree.wbs[child] = number
            tree.level[child] = depth
            walk(child, number, depth + 1)

    # 再帰の深さが極端な場合に備えて反復でも書けるが、WBS の階層は高々数十なので再帰で十分
    walk("", "", 0)
    return tree


def order_between(before: Optional[float], after: Optional[float]) -> float:
    """2 つの並び順キーの間に入る値を返す。"""
    if before is None and after is None:
        return 1.0
    if before is None:
        return float(after) - 1.0
    if after is None:
        return float(before) + 1.0
    return (float(before) + float(after)) / 2.0


def needs_renumber(keys: Iterable[float]) -> bool:
    """同じ値の並び順キー (Excel で直接追加した行など) があれば振り直しが必要。"""
    values = list(keys)
    return len(values) != len(set(values))


def resolve_parent_by_wbs(wbs_numbers: Dict[str, str], wbs_value: Any) -> Optional[str]:
    """WBS 番号 (例: "1.2.3") から親 ("1.2") の ID を探す。"""
    text = _text(wbs_value)
    if "." not in text:
        return None
    parent_number = text.rsplit(".", 1)[0].strip()
    for rid, number in wbs_numbers.items():
        if number == parent_number:
            return rid
    return None
