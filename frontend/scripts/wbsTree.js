/*
 * WBS (タスクの入れ子構造) の共通ユーティリティ。
 *
 * タスクは parentId (親タスクの id) と order (兄弟内の並び順) だけを持ち、
 * WBS 番号・階層・パンくず・進捗の集計はここで毎回導出する (backend/wbs.py と同じ規則)。
 *   - 親が存在しない / 循環している → 最上位として扱う
 *   - 並び順は order 昇順。order が無い場合は直前の兄弟の直後
 *
 * build() は各タスクオブジェクトに次のプロパティを付与する:
 *   parentId, wbs, level, childIds, hasChildren, ancestorIds, path (祖先タスク名),
 *   progress { done, total, ratio } (配下の末端タスクの完了率),
 *   rollupDue (配下を含めた最も遅い期限), rollupStartDue (最も早い期限)
 */
(function (global) {
  'use strict';

  const DONE_WORDS = new Set(['完了', '完了済み', '完了済', 'done', 'completed']);

  function isDone(status) {
    const text = String(status ?? '').trim().toLowerCase().replace(/\s+/g, '');
    return DONE_WORDS.has(text);
  }

  function keyOf(task) {
    if (!task || typeof task !== 'object') return '';
    const id = task.id ?? task.No;
    return id === null || id === undefined ? '' : String(id);
  }

  function parseOrder(value) {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  }

  function build(tasks) {
    const list = Array.isArray(tasks) ? tasks.filter(t => t && typeof t === 'object') : [];
    const byId = new Map();
    list.forEach(task => {
      const id = keyOf(task);
      if (id && !byId.has(id)) byId.set(id, task);
    });

    // 実効的な親 (存在しない親・自分自身・循環を除外)
    const parentOf = new Map();
    list.forEach(task => {
      const id = keyOf(task);
      const pid = String(task.parentId ?? '').trim();
      parentOf.set(id, pid && pid !== id && byId.has(pid) ? pid : '');
    });
    list.forEach(task => {
      const id = keyOf(task);
      const seen = new Set([id]);
      let cur = parentOf.get(id);
      while (cur) {
        if (seen.has(cur)) {
          parentOf.set(id, '');
          break;
        }
        seen.add(cur);
        cur = parentOf.get(cur) || '';
      }
    });

    const grouped = new Map();
    list.forEach((task, pos) => {
      const pid = parentOf.get(keyOf(task)) || '';
      if (!grouped.has(pid)) grouped.set(pid, []);
      grouped.get(pid).push({ task, pos });
    });
    const children = new Map();
    grouped.forEach((items, pid) => {
      let last = null;
      const keyed = items.map(({ task, pos }) => {
        let key = parseOrder(task.order);
        if (key === null) key = last === null ? 0 : last;
        last = key;
        return { task, pos, key };
      });
      keyed.sort((a, b) => (a.key - b.key) || (a.pos - b.pos));
      children.set(pid, keyed.map(item => item.task));
    });

    const ordered = [];
    const walk = (pid, prefix, level, ancestors, path) => {
      (children.get(pid) || []).forEach((task, idx) => {
        const id = keyOf(task);
        const wbs = prefix ? `${prefix}.${idx + 1}` : String(idx + 1);
        const kids = children.get(id) || [];
        task.parentId = pid;
        task.wbs = wbs;
        task.level = level;
        task.childIds = kids.map(keyOf);
        task.hasChildren = kids.length > 0;
        task.ancestorIds = ancestors.slice();
        task.path = path.slice();
        ordered.push(task);
        walk(id, wbs, level + 1, ancestors.concat(id), path.concat(String(task.タスク ?? '')));
      });
    };
    walk('', '', 0, [], []);

    // 進捗・期限の集計 (子から親へ)
    for (let i = ordered.length - 1; i >= 0; i -= 1) {
      const task = ordered[i];
      const kids = children.get(keyOf(task)) || [];
      const ownDue = String(task.期限 ?? '').trim();
      let latest = ownDue;
      let earliest = ownDue;
      if (kids.length === 0) {
        task.progress = { done: isDone(task.ステータス) ? 1 : 0, total: 1, ratio: isDone(task.ステータス) ? 1 : 0 };
      } else {
        let done = 0;
        let total = 0;
        kids.forEach(child => {
          done += child.progress.done;
          total += child.progress.total;
          if (child.rollupDue && (!latest || child.rollupDue > latest)) latest = child.rollupDue;
          if (child.rollupStartDue && (!earliest || child.rollupStartDue < earliest)) earliest = child.rollupStartDue;
        });
        task.progress = { done, total, ratio: total > 0 ? done / total : 0 };
      }
      task.rollupDue = latest;
      task.rollupStartDue = earliest;
    }

    const descendantsOf = (id) => {
      const result = [];
      const stack = (children.get(String(id)) || []).slice().reverse();
      while (stack.length) {
        const cur = stack.pop();
        result.push(cur);
        (children.get(keyOf(cur)) || []).slice().reverse().forEach(c => stack.push(c));
      }
      return result;
    };

    const isAncestor = (ancestorId, id) => {
      let cur = parentOf.get(String(id)) || '';
      const guard = new Set();
      while (cur && !guard.has(cur)) {
        if (cur === String(ancestorId)) return true;
        guard.add(cur);
        cur = parentOf.get(cur) || '';
      }
      return false;
    };

    return {
      ordered,
      byId,
      children: (id) => (children.get(id === undefined || id === null ? '' : String(id)) || []).slice(),
      roots: (children.get('') || []).slice(),
      descendantsOf,
      isAncestor,
      get: (id) => byId.get(String(id)),
    };
  }

  /** タスク一覧に階層情報を付与し、WBS の表示順で返す。 */
  function decorate(tasks) {
    return build(tasks).ordered;
  }

  /** 親タスク候補 (自分自身と配下を除く) を表示順で返す。 */
  function parentCandidates(tasks, excludeId) {
    const tree = build(tasks);
    const exclude = new Set();
    if (excludeId !== undefined && excludeId !== null && excludeId !== '') {
      exclude.add(String(excludeId));
      tree.descendantsOf(excludeId).forEach(t => exclude.add(keyOf(t)));
    }
    return tree.ordered.filter(t => !exclude.has(keyOf(t)));
  }

  /** 「親 › 子 › 孫」形式のパンくず文字列 */
  function pathLabel(task, separator = ' › ') {
    const path = Array.isArray(task?.path) ? task.path : [];
    return path.filter(Boolean).join(separator);
  }

  /** セレクトボックス用のインデント付きラベル */
  function indentedLabel(task) {
    const level = Number(task?.level) || 0;
    const pad = level > 0 ? `${'　'.repeat(level)}└ ` : '';
    return `${pad}${task?.wbs ? `${task.wbs} ` : ''}${task?.タスク ?? ''}`;
  }

  /** フィルター結果に、表示に必要な祖先タスクを補って WBS 順で返す (context=true は祖先のみ) */
  function withAncestors(allTasks, matched) {
    const tree = build(allTasks);
    const matchedIds = new Set((matched || []).map(keyOf));
    const needed = new Set(matchedIds);
    matchedIds.forEach(id => {
      const task = tree.get(id);
      (task?.ancestorIds || []).forEach(aid => needed.add(aid));
    });
    return tree.ordered
      .filter(t => needed.has(keyOf(t)))
      .map(t => ({ task: t, context: !matchedIds.has(keyOf(t)) }));
  }

  global.TaskTree = {
    build,
    decorate,
    parentCandidates,
    pathLabel,
    indentedLabel,
    withAncestors,
    keyOf,
    isDone,
  };
}(window));
