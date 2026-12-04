/* eslint-disable no-console */
(function (global) {
  'use strict';

  const validationExports = global.TaskValidation || {};
  const PRIORITY_DEFAULT_OPTIONS = Array.isArray(validationExports.PRIORITY_DEFAULT_OPTIONS)
    ? validationExports.PRIORITY_DEFAULT_OPTIONS
    : ['高', '中', '低'];
  const DEFAULT_STATUSES = Array.isArray(validationExports.DEFAULT_STATUSES)
    ? validationExports.DEFAULT_STATUSES
    : ['未着手', '進行中', '完了', '保留'];
  const UNSET_STATUS_LABEL = validationExports.UNSET_STATUS_LABEL || 'ステータス未設定';
  const normalizeStatusLabel = typeof validationExports.normalizeStatusLabel === 'function'
    ? validationExports.normalizeStatusLabel
    : (value) => {
      const text = String(value ?? '').trim();
      return text || UNSET_STATUS_LABEL;
    };
  const denormalizeStatusLabel = typeof validationExports.denormalizeStatusLabel === 'function'
    ? validationExports.denormalizeStatusLabel
    : (value) => {
      const text = String(value ?? '').trim();
      return text === UNSET_STATUS_LABEL ? '' : text;
    };
  const normalizeValidationValues = typeof validationExports.normalizeValidationValues === 'function'
    ? validationExports.normalizeValidationValues
    : (rawList) => {
      if (!Array.isArray(rawList)) return [];
      const seen = new Set();
      const values = [];
      rawList.forEach(v => {
        const text = String(v ?? '').trim();
        if (!text || seen.has(text)) return;
        seen.add(text);
        values.push(text);
      });
      return values;
    };
  const createPriorityHelper = typeof validationExports.createPriorityHelper === 'function'
    ? validationExports.createPriorityHelper
    : () => {
      throw new Error('createPriorityHelper is not available');
    };

  function ready(fn) {
    if (document.readyState !== 'loading') {
      try {
        fn();
      } catch (err) {
        console.error('[kanban] ready callback failed', err);
      }
      return;
    }
    document.addEventListener('DOMContentLoaded', () => {
      try {
        fn();
      } catch (err) {
        console.error('[kanban] ready callback failed', err);
      }
    }, { once: true });
  }

  function createMockApi() {
    const baseStatuses = ['未着手', '進行中', '完了', '保留'];
    const statusSet = new Set(baseStatuses);
    const pad = (n) => String(n).padStart(2, '0');
    const toISO = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    const today = new Date();
    const dueIn = (days) => {
      const d = new Date(today);
      d.setDate(today.getDate() + days);
      return toISO(d);
    };
    // [タスク, ステータス, 担当者, 優先度, 期限(今日からの日数 / null), 子タスク]
    const sample = [
      ['Webサイトリニューアル', '進行中', '田中', '高', 30, [
        ['要件定義', '完了', '田中', '高', -10, [
          ['関係者ヒアリング', '完了', '佐藤', '中', -15, []],
          ['要件定義書の作成', '完了', '田中', '高', -10, []],
        ]],
        ['設計', '進行中', '佐藤', '高', 5, [
          ['画面設計', '進行中', '佐藤', '高', 2, []],
          ['DB設計', '未着手', '鈴木', '中', 5, []],
        ]],
        ['実装', '未着手', '鈴木', '中', 20, [
          ['フロントエンド', '未着手', '高橋', '中', 18, []],
          ['バックエンド', '未着手', '鈴木', '中', 20, []],
        ]],
        ['リリース判定', '未着手', '田中', '高', 30, []],
      ]],
      ['社内勉強会', '保留', '高橋', '低', null, [
        ['資料作成', '保留', '高橋', '低', 0, []],
      ]],
    ];
    let nextNo = 1;
    // No はバックエンドと同様にセッション中は不変 (削除しても他タスクの番号はずれない)
    const tasks = [];
    const addSample = (items, parentId) => {
      items.forEach(([title, status, who, prio, due, kids], idx) => {
        const no = nextNo++;
        const record = {
          ステータス: status,
          タスク: title,
          担当者: who,
          優先度: prio,
          期限: due === null ? '' : dueIn(due),
          備考: '',
          parentId,
          order: idx + 1,
          __no: no,
        };
        tasks.push(record);
        addSample(kids, `mock-${no}`);
      });
    };
    addSample(sample, '');
    let validations = {
      'ステータス': Array.from(statusSet),
      '優先度': [...PRIORITY_DEFAULT_OPTIONS]
    };

    const sanitizeStatus = (status) => {
      const text = String(status ?? '').trim();
      if (text) return text;
      return baseStatuses[0];
    };

    const toIsoDate = (value) => {
      if (!value) return '';
      const parsed = new Date(value);
      if (Number.isNaN(parsed.getTime())) return '';
      return toISO(parsed);
    };

    const normalizePriority = (value) => {
      if (value === null || value === undefined) return '';
      const text = String(value).trim();
      return text;
    };

    const normalizeTask = (payload) => {
      const status = sanitizeStatus(payload?.ステータス);
      statusSet.add(status);

      const title = String(payload?.タスク ?? '').trim();
      if (!title) {
        throw new Error('タスクは必須です');
      }

      return {
        ステータス: status,
        タスク: title,
        担当者: String(payload?.担当者 ?? '').trim(),
        優先度: normalizePriority(payload?.優先度),
        期限: toIsoDate(payload?.期限),
        備考: String(payload?.備考 ?? '')
      };
    };

    const idOf = (record) => `mock-${record.__no}`;
    const toPublic = (task) => {
      const { __no, ...rest } = task;
      return { ...rest, No: __no, id: idOf(task) };
    };
    const withSequentialNo = () => {
      const tree = global.TaskTree ? global.TaskTree.build(tasks.map(toPublic)) : null;
      return tree ? tree.ordered : tasks.map(toPublic);
    };

    const locateTask = (no) => {
      if (no && typeof no === 'object') no = no.id ?? no.No;
      const key = String(no ?? '').replace(/^mock-/, '');
      const idx = tasks.findIndex(task => String(task.__no) === key);
      if (idx < 0) {
        return null;
      }
      return { index: idx, record: tasks[idx] };
    };

    const resolveId = (ref) => {
      if (ref === null || ref === undefined || ref === '' || ref === 0) return '';
      const located = locateTask(ref);
      if (!located) throw new Error('指定したタスクが見つかりません');
      return idOf(located.record);
    };

    const currentTree = () => global.TaskTree.build(tasks.map(toPublic));

    // backend の TaskStore._place_node と同じ規則で親と並び順を決める
    const placeNode = (record, parentRef, beforeRef) => {
      const id = idOf(record);
      const parentId = resolveId(parentRef);
      const beforeId = beforeRef ? resolveId(beforeRef) : '';
      const tree = currentTree();
      if (parentId === id || (parentId && tree.isAncestor(id, parentId))) {
        throw new Error('タスクを自分自身や配下のタスクの下には移動できません。');
      }
      const siblings = tree.children(parentId).filter(t => t.id !== id);
      let keys = siblings.map(t => Number(t.order) || 0);
      if (new Set(keys).size !== keys.length) {
        siblings.forEach((t, i) => { locateTask(t.id).record.order = i + 1; });
        keys = siblings.map((_, i) => i + 1);
      }
      const found = siblings.findIndex(t => t.id === beforeId);
      const index = beforeId && found >= 0 ? found : siblings.length;
      const prev = index > 0 ? keys[index - 1] : null;
      const next = index < keys.length ? keys[index] : null;
      let order = 1;
      if (prev === null && next !== null) order = next - 1;
      else if (prev !== null && next === null) order = prev + 1;
      else if (prev !== null && next !== null) order = (prev + next) / 2;
      record.parentId = parentId;
      record.order = order;
    };

    const findPublic = (record) => withSequentialNo().find(t => t.No === record.__no) || toPublic(record);

    const updateValidations = (payload) => {
      const withFallbacks = (source) => {
        const merged = { ...source };
        if (!Array.isArray(merged['ステータス']) || merged['ステータス'].length === 0) {
          merged['ステータス'] = Array.from(statusSet);
        }
        if (!Array.isArray(merged['優先度']) || merged['優先度'].length === 0) {
          merged['優先度'] = [...PRIORITY_DEFAULT_OPTIONS];
        }
        return merged;
      };

      if (!payload || typeof payload !== 'object') {
        validations = withFallbacks({});
        return validations;
      }
      const cleaned = {};
      Object.keys(payload).forEach(key => {
        const raw = Array.isArray(payload[key]) ? payload[key] : [];
        const seen = new Set();
        const values = [];
        raw.forEach(v => {
          const text = String(v ?? '').trim();
          if (!text || seen.has(text)) return;
          seen.add(text);
          values.push(text);
        });
        if (values.length > 0) cleaned[key] = values;
      });
      validations = withFallbacks(cleaned);
      if (Array.isArray(validations['ステータス'])) {
        validations['ステータス'].forEach(v => statusSet.add(v));
      }
      return validations;
    };

    return {
      async get_tasks() {
        return withSequentialNo();
      },
      async get_statuses() {
        return Array.from(statusSet);
      },
      async get_validations() {
        return { ...validations };
      },
      async update_validations(payload) {
        const updated = updateValidations(payload);
        return { ok: true, validations: { ...updated }, statuses: Array.from(statusSet) };
      },
      async add_task(payload) {
        const record = { ...normalizeTask(payload), parentId: '', order: null, __no: nextNo++ };
        tasks.push(record);
        try {
          placeNode(record, payload?.parentId, payload?.beforeId);
        } catch (err) {
          tasks.pop();
          throw err;
        }
        return findPublic(record);
      },
      async update_task(no, payload) {
        const located = locateTask(no);
        if (!located) throw new Error('指定したタスクが見つかりません');
        const { record } = located;
        Object.assign(record, normalizeTask({ ...record, ...payload }));
        if (payload && Object.prototype.hasOwnProperty.call(payload, 'parentId')) {
          const nextParent = resolveId(payload.parentId);
          if (nextParent !== (record.parentId || '') || payload.beforeId) {
            placeNode(record, nextParent, payload.beforeId);
          }
        }
        return findPublic(record);
      },
      async move_task_node(no, parent, before) {
        const located = locateTask(no);
        if (!located) throw new Error('指定したタスクが見つかりません');
        placeNode(located.record, parent, before);
        return findPublic(located.record);
      },
      async indent_task(no) {
        const located = locateTask(no);
        if (!located) throw new Error('指定したタスクが見つかりません');
        const tree = currentTree();
        const id = idOf(located.record);
        const siblings = tree.children(tree.get(id).parentId);
        const idx = siblings.findIndex(t => t.id === id);
        if (idx <= 0) throw new Error('直前に同じ階層のタスクが無いため、一段下げられません。');
        placeNode(located.record, siblings[idx - 1].id, null);
        return findPublic(located.record);
      },
      async outdent_task(no) {
        const located = locateTask(no);
        if (!located) throw new Error('指定したタスクが見つかりません');
        const tree = currentTree();
        const parentId = tree.get(idOf(located.record)).parentId;
        if (!parentId) throw new Error('最上位のタスクはこれ以上上げられません。');
        const grand = tree.get(parentId).parentId;
        const uncles = tree.children(grand);
        const idx = uncles.findIndex(t => t.id === parentId);
        placeNode(located.record, grand, uncles[idx + 1]?.id || null);
        return findPublic(located.record);
      },
      async delete_task(no) {
        const located = locateTask(no);
        if (!located) return false;
        const id = idOf(located.record);
        const targets = new Set([id, ...currentTree().descendantsOf(id).map(t => t.id)]);
        for (let i = tasks.length - 1; i >= 0; i -= 1) {
          if (targets.has(idOf(tasks[i]))) tasks.splice(i, 1);
        }
        return true;
      },
      async move_task(no, status) {
        return this.update_task(no, { ステータス: status });
      },
      async save_excel() {
        return {
          ok: true,
          path: 'mock://task.xlsx',
          conflicts: [],
          remoteChanges: 0,
          dirty: false,
          tasks: withSequentialNo(),
          statuses: Array.from(statusSet),
          validations: { ...validations },
        };
      },
      async reload_from_excel() {
        return {
          ok: true,
          tasks: withSequentialNo(),
          statuses: Array.from(statusSet),
          validations: { ...validations }
        };
      },
      async get_state_snapshot() {
        return {
          tasks: withSequentialNo(),
          statuses: Array.from(statusSet),
          validations: { ...validations }
        };
      }
    };
  }

  function sanitizeTaskRecord(task, fallbackIndex = 0) {
    if (!task || typeof task !== 'object') return null;
    const title = String(task.タスク ?? '').trim();
    if (!title) return null;
    const sanitized = { ...task, タスク: title };
    const noValue = sanitized.No;
    const noText = noValue === null || noValue === undefined ? '' : String(noValue).trim();
    if (!noText) {
      sanitized.No = fallbackIndex + 1;
    }
    return sanitized;
  }

  /**
   * タスク一覧を正規化し、WBS の階層情報 (wbs / level / path / progress など) を付与して
   * WBS の表示順で返す。1 件だけ更新した後も、親の進捗などを再計算するため一覧ごと通すこと。
   */
  function sanitizeTaskList(rawList) {
    if (!Array.isArray(rawList)) return [];
    const result = [];
    rawList.forEach(item => {
      const sanitized = sanitizeTaskRecord(item, result.length);
      if (sanitized) {
        result.push(sanitized);
      }
    });
    return global.TaskTree ? global.TaskTree.decorate(result) : result;
  }

  /** API 経由で一覧を取り直す (構造が変わる操作の後に使う)。失敗時は手元の一覧を再計算する。 */
  async function refetchTasks(api, fallback) {
    if (api && typeof api.get_tasks === 'function') {
      try {
        return sanitizeTaskList(await api.get_tasks());
      } catch (err) {
        console.warn('[kanban] get_tasks failed', err);
      }
    }
    return sanitizeTaskList(Array.isArray(fallback) ? fallback : []);
  }

  function normalizeStatePayload(payload) {
    if (!payload) return {};
    if (typeof payload === 'string') {
      try {
        return JSON.parse(payload) || {};
      } catch (err) {
        console.warn('[kanban] failed to parse payload string', err);
        return {};
      }
    }
    if (typeof payload === 'object') return payload;
    return {};
  }

  function getPriorityLevel(value) {
    const label = String(value ?? '').trim();
    if (!label) return 'unset';
    if (label === '低') return 'low';
    if (label === '中') return 'medium';
    if (label === '高') return 'high';
    return 'custom';
  }

  function setupDragViewportAutoScroll({ margin = 80, maxStep = 24 } = {}) {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      return () => {};
    }

    let dragDepth = 0;

    const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

    const handleDragStart = () => {
      dragDepth += 1;
    };

    const reset = () => {
      dragDepth = Math.max(0, dragDepth - 1);
    };

    const handleDragOver = (event) => {
      if (dragDepth <= 0) return;
      if (typeof event?.clientY !== 'number') return;

      const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
      if (!viewportHeight) return;

      let delta = 0;
      if (event.clientY < margin) {
        const intensity = (margin - event.clientY) / margin;
        delta = -Math.ceil(clamp(intensity, 0, 1) * maxStep);
      } else if (event.clientY > viewportHeight - margin) {
        const intensity = (event.clientY - (viewportHeight - margin)) / margin;
        delta = Math.ceil(clamp(intensity, 0, 1) * maxStep);
      }

      if (delta !== 0) {
        window.scrollBy({ top: delta, behavior: 'auto' });
      }
    };

    document.addEventListener('dragstart', handleDragStart, { passive: true });
    document.addEventListener('dragend', reset, { passive: true });
    document.addEventListener('drop', reset, { passive: true });
    document.addEventListener('dragover', handleDragOver, { passive: true });

    return () => {
      document.removeEventListener('dragstart', handleDragStart);
      document.removeEventListener('dragend', reset);
      document.removeEventListener('drop', reset);
      document.removeEventListener('dragover', handleDragOver);
      dragDepth = 0;
    };
  }

  function parseISODate(value) {
    if (!value) return null;
    if (value instanceof Date) {
      const time = value.getTime();
      return Number.isNaN(time) ? null : new Date(time);
    }
    const text = String(value).trim();
    if (!text) return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    if (!match) return null;
    const dt = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    return Number.isNaN(dt.getTime()) ? null : dt;
  }

  function formatDateInputValue(date) {
    if (!date) return '';
    const dt = date instanceof Date ? new Date(date.getTime()) : parseISODate(date);
    if (!dt || Number.isNaN(dt.getTime())) return '';
    const year = dt.getFullYear();
    const month = String(dt.getMonth() + 1).padStart(2, '0');
    const day = String(dt.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  function startOfWeek(date) {
    const base = date instanceof Date ? new Date(date.getTime()) : parseISODate(date);
    if (!base || Number.isNaN(base.getTime())) return null;
    base.setHours(0, 0, 0, 0);
    base.setDate(base.getDate() - base.getDay());
    return base;
  }

  function endOfWeek(date) {
    const start = startOfWeek(date);
    if (!start) return null;
    const end = new Date(start.getTime());
    end.setDate(start.getDate() + 6);
    return end;
  }

  function getDueFilterPreset(presetName, options = {}) {
    const name = String(presetName ?? '').trim();
    const todayBase = options.today instanceof Date
      ? new Date(options.today.getTime())
      : new Date();
    todayBase.setHours(0, 0, 0, 0);

    const result = { mode: 'none', from: '', to: '' };

    if (name === 'this-week') {
      const weekEnd = endOfWeek(todayBase);
      if (!weekEnd) return null;
      result.mode = 'before';
      result.from = formatDateInputValue(weekEnd);
      return result;
    }

    if (name === 'next-week') {
      const weekStart = startOfWeek(todayBase);
      if (!weekStart) return null;
      const nextWeekStart = new Date(weekStart.getTime());
      nextWeekStart.setDate(weekStart.getDate() + 7);
      const nextWeekEnd = new Date(nextWeekStart.getTime());
      nextWeekEnd.setDate(nextWeekStart.getDate() + 6);
      result.mode = 'before';
      result.from = formatDateInputValue(nextWeekEnd);
      return result;
    }

    return null;
  }

  function isCompletedStatus(value) {
    const text = String(value ?? '').trim();
    if (!text) return false;
    const normalized = text.toLowerCase().replace(/\s+/g, '');
    return normalized === '完了'
      || normalized === '完了済み'
      || normalized === '完了済'
      || normalized === 'done'
      || normalized === 'completed';
  }

  function getDueState(task) {
    if (!task || typeof task !== 'object') return null;
    if (isCompletedStatus(task.ステータス)) return null;

    const dueDate = parseISODate(task.期限 || '');
    if (!dueDate) return null;

    const due = new Date(dueDate.getTime());
    due.setHours(0, 0, 0, 0);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const diffDays = Math.ceil((due.getTime() - today.getTime()) / 86400000);

    if (diffDays < 0) {
      const abs = Math.abs(diffDays);
      return {
        level: 'overdue',
        diff: abs,
        label: `${abs}日超過`
      };
    }

    if (diffDays === 0) {
      return {
        level: 'warning',
        diff: 0,
        label: '本日期限'
      };
    }

    const label = `あと${diffDays}日`;
    if (diffDays <= 3) {
      return {
        level: 'warning',
        diff: diffDays,
        label,
      };
    }

    return {
      level: 'normal',
      diff: diffDays,
      label,
    };
  }

  function summarizeAssigneeWorkload(tasks, {
    normalizeStatusLabel: normalizeStatus = (value) => {
      const text = String(value ?? '').trim();
      return text || UNSET_STATUS_LABEL;
    },
    unassignedKey = '__UNASSIGNED__',
    unassignedLabel = '（未割り当て）',
    getDueState: dueEvaluator = null,
  } = {}) {
    const list = Array.isArray(tasks) ? tasks : [];
    const map = new Map();
    const assignees = [];
    const statusSet = new Set();

    list.forEach(task => {
      if (!task || typeof task !== 'object') return;
      const rawAssignee = String(task.担当者 ?? '').trim();
      const key = rawAssignee || unassignedKey;
      const label = rawAssignee || unassignedLabel;

      let entry = map.get(key);
      if (!entry) {
        entry = {
          key,
          label,
          total: 0,
          statusCounts: Object.create(null),
          due: { warning: 0, overdue: 0 },
        };
        map.set(key, entry);
        assignees.push(entry);
      }

      entry.total += 1;

      const status = normalizeStatus(task.ステータス);
      const statusKey = String(status ?? '').trim() || UNSET_STATUS_LABEL;
      statusSet.add(statusKey);
      entry.statusCounts[statusKey] = (entry.statusCounts[statusKey] || 0) + 1;

      if (typeof dueEvaluator === 'function') {
        const state = dueEvaluator(task);
        if (state?.level === 'overdue') {
          entry.due.overdue += 1;
        } else if (state?.level === 'warning') {
          entry.due.warning += 1;
        }
      }
    });

    assignees.sort((a, b) => {
      if (b.total !== a.total) return b.total - a.total;
      return a.label.localeCompare(b.label, 'ja');
    });

    return {
      assignees,
      statuses: Array.from(statusSet),
    };
  }

  function createWorkloadSummary({
    container,
    bodySelector = '.workload-summary-body',
    metaSelector = '.workload-summary-meta',
    toggleSelector = '.workload-toggle',
    normalizeStatusLabel: normalizeStatus = (value) => {
      const text = String(value ?? '').trim();
      return text || UNSET_STATUS_LABEL;
    },
    unassignedKey = '__UNASSIGNED__',
    unassignedLabel = '（未割り当て）',
    allKey = '__ALL__',
    getStatuses = () => [],
    getActiveAssignee = () => null,
    getDueState: dueEvaluator = null,
    highlightPredicate = (entry) => (entry?.due?.overdue ?? 0) > 0,
    onSelectAssignee = null,
  } = {}) {
    if (!container) {
      return { update() {} };
    }

    const body = container.querySelector(bodySelector) || container;
    const metaEl = container.querySelector(metaSelector) || null;
    const toggleEl = container.querySelector(toggleSelector) || null;

    let metaTextNode = null;
    let resetButton = null;
    if (metaEl) {
      metaEl.innerHTML = '';
      metaTextNode = document.createElement('span');
      metaTextNode.className = 'workload-summary-text';
      metaEl.appendChild(metaTextNode);
      if (typeof onSelectAssignee === 'function') {
        resetButton = document.createElement('button');
        resetButton.type = 'button';
        resetButton.className = 'assignee-reset';
        resetButton.dataset.assigneeFilter = allKey;
        resetButton.textContent = '全員を表示';
        metaEl.appendChild(resetButton);
      }
    }

    const USER_OVERRIDE_ATTR = 'data-workload-user-toggle';

    const setCollapsed = (collapsed) => {
      if (collapsed) {
        container.classList.add('is-collapsed');
      } else {
        container.classList.remove('is-collapsed');
      }
      if (toggleEl) {
        toggleEl.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      }
    };

    if (toggleEl) {
      toggleEl.addEventListener('click', () => {
        const collapsed = !container.classList.contains('is-collapsed');
        setCollapsed(collapsed);
        container.setAttribute(USER_OVERRIDE_ATTR, '1');
      });
    }

    const mediaQuery = typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 900px)')
      : null;

    const applyMediaState = () => {
      if (!mediaQuery) return;
      if (mediaQuery.matches) {
        container.classList.add('is-collapsible');
        if (!container.hasAttribute(USER_OVERRIDE_ATTR)) {
          setCollapsed(true);
        }
      } else {
        container.classList.remove('is-collapsible');
        container.removeAttribute(USER_OVERRIDE_ATTR);
        setCollapsed(false);
      }
    };

    if (mediaQuery) {
      if (typeof mediaQuery.addEventListener === 'function') {
        mediaQuery.addEventListener('change', applyMediaState);
      } else if (typeof mediaQuery.addListener === 'function') {
        mediaQuery.addListener(applyMediaState);
      }
      applyMediaState();
    }

    if (typeof onSelectAssignee === 'function') {
      container.addEventListener('click', (ev) => {
        const target = ev.target.closest('[data-assignee-filter]');
        if (!target || !container.contains(target)) return;
        ev.preventDefault();
        const value = target.dataset.assigneeFilter;
        onSelectAssignee(value);
      });
    }

    const highlightFn = typeof highlightPredicate === 'function'
      ? highlightPredicate
      : () => false;

    const update = (tasks, meta = {}) => {
      const list = Array.isArray(tasks) ? tasks : [];
      const activeAssignee = typeof getActiveAssignee === 'function' ? getActiveAssignee() : null;

      if (metaTextNode) {
        const total = Number.isFinite(meta.total) ? meta.total : list.length;
        const overall = Number.isFinite(meta.overall) ? meta.overall : undefined;
        const pieces = [`表示: ${total}件`];
        if (Number.isFinite(overall) && overall !== total) {
          pieces.push(`全体: ${overall}件`);
        }
        metaTextNode.textContent = pieces.join(' / ');
      }

      if (resetButton) {
        const disabled = !activeAssignee || activeAssignee === allKey;
        resetButton.classList.toggle('is-disabled', disabled);
        resetButton.disabled = disabled;
      }

      if (list.length === 0) {
        body.innerHTML = '';
        const empty = document.createElement('div');
        empty.className = 'workload-empty';
        empty.textContent = '担当者別サマリーを表示するカードがありません。';
        body.appendChild(empty);
        return;
      }

      const summary = summarizeAssigneeWorkload(list, {
        normalizeStatusLabel: normalizeStatus,
        unassignedKey,
        unassignedLabel,
        getDueState: dueEvaluator,
      });

      const statusOrder = [];
      const seenStatuses = new Set();
      const baseStatuses = typeof getStatuses === 'function' ? getStatuses() : [];
      if (Array.isArray(baseStatuses)) {
        baseStatuses.forEach(status => {
          const text = String(status ?? '').trim();
          if (!text || seenStatuses.has(text)) return;
          seenStatuses.add(text);
          statusOrder.push(text);
        });
      }
      summary.statuses.forEach(status => {
        const text = String(status ?? '').trim();
        if (!text || seenStatuses.has(text)) return;
        seenStatuses.add(text);
        statusOrder.push(text);
      });

      const fragment = document.createDocumentFragment();
      summary.assignees.forEach(entry => {
        const article = document.createElement('article');
        article.className = 'workload-entry';
        if ((entry.due?.overdue ?? 0) > 0) {
          article.classList.add('has-overdue');
        } else if ((entry.due?.warning ?? 0) > 0) {
          article.classList.add('has-warning');
        }
        if (highlightFn(entry)) {
          article.classList.add('is-heavy');
        }
        if (activeAssignee && activeAssignee === entry.key) {
          article.classList.add('is-active');
        }

        const header = document.createElement('div');
        header.className = 'workload-entry-header';

        const nameBtn = document.createElement('button');
        nameBtn.type = 'button';
        nameBtn.className = 'assignee-button';
        nameBtn.dataset.assigneeFilter = entry.key;
        nameBtn.textContent = entry.label;
        if (activeAssignee && activeAssignee === entry.key) {
          nameBtn.classList.add('is-active');
        }
        header.appendChild(nameBtn);

        const total = document.createElement('span');
        total.className = 'workload-total';
        total.textContent = `${entry.total}件`;
        header.appendChild(total);
        article.appendChild(header);

        const statusesWrap = document.createElement('div');
        statusesWrap.className = 'workload-statuses';
        let statusCount = 0;
        statusOrder.forEach(status => {
          const count = entry.statusCounts?.[status] || 0;
          if (count <= 0) return;
          statusCount += 1;
          const chip = document.createElement('span');
          chip.className = 'status-chip';
          chip.dataset.status = status;
          chip.textContent = `${status} `;
          const countSpan = document.createElement('span');
          countSpan.className = 'status-count';
          countSpan.textContent = `${count}`;
          chip.appendChild(countSpan);
          statusesWrap.appendChild(chip);
        });
        if (statusCount === 0) {
          const chip = document.createElement('span');
          chip.className = 'status-chip';
          chip.textContent = 'ステータスなし';
          statusesWrap.appendChild(chip);
        }
        article.appendChild(statusesWrap);

        const dueWrap = document.createElement('div');
        dueWrap.className = 'workload-due';
        const overdueCount = entry.due?.overdue || 0;
        const warningCount = entry.due?.warning || 0;
        if (overdueCount > 0) {
          const span = document.createElement('span');
          span.className = 'due-overdue';
          span.textContent = `期限超過 ${overdueCount}件`;
          dueWrap.appendChild(span);
        }
        if (warningCount > 0) {
          const span = document.createElement('span');
          span.className = 'due-warning';
          span.textContent = `期限警告 ${warningCount}件`;
          dueWrap.appendChild(span);
        }
        if (!dueWrap.children.length) {
          const span = document.createElement('span');
          span.textContent = '期限警告なし';
          dueWrap.appendChild(span);
        }
        article.appendChild(dueWrap);

        fragment.appendChild(article);
      });

      body.innerHTML = '';
      body.appendChild(fragment);
    };

    return { update };
  }

  const PRIORITY_LABEL_ORDER = new Map([
    ['最優先', 0],
    ['緊急', 0],
    ['高', 1],
    ['High', 1],
    ['中', 2],
    ['Medium', 2],
    ['低', 3],
    ['Low', 3],
    ['通常', 4],
    ['Normal', 4],
    ['後回し', 5],
    ['Low Priority', 5],
  ]);

  function prioritySortKey(value) {
    if (value === null || value === undefined) return { weight: 1001, label: '' };
    if (typeof value === 'number' && !Number.isNaN(value)) return { weight: value, label: '' };
    const str = String(value).trim();
    if (!str) return { weight: 1001, label: '' };
    const num = Number(str);
    if (!Number.isNaN(num)) return { weight: num, label: '' };
    if (PRIORITY_LABEL_ORDER.has(str)) return { weight: PRIORITY_LABEL_ORDER.get(str), label: '' };
    return { weight: 1000, label: str };
  }

  function comparePriorityValues(a, b) {
    const ka = prioritySortKey(a);
    const kb = prioritySortKey(b);
    if (ka.weight !== kb.weight) return ka.weight - kb.weight;
    return ka.label.localeCompare(kb.label, 'ja');
  }

  function statusColor(name) {
    const normalized = normalizeStatusLabel(name);
    if (normalized === UNSET_STATUS_LABEL) {
      return 'rgba(148, 163, 184, 0.8)';
    }
    const key = normalized.replace(/\s+/g, '').toLowerCase();
    switch (key) {
      case '未着手':
      case 'notstarted':
        return 'rgba(248, 113, 113, 0.8)';
      case '進行中':
      case '対応中':
      case 'inprogress':
        return 'rgba(56, 189, 248, 0.8)';
      case '保留':
      case 'pending':
        return 'rgba(250, 204, 21, 0.8)';
      case '完了':
      case '完了済み':
      case '完了済':
      case 'done':
      case 'completed':
        return 'rgba(34, 197, 94, 0.8)';
      default:
        return 'rgba(129, 140, 248, 0.8)';
    }
  }

  function toISODate(date) {
    const tzOffset = date.getTimezoneOffset() * 60000;
    return new Date(date.getTime() - tzOffset).toISOString().slice(0, 10);
  }

  function toLocaleDate(date) {
    return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
  }

  function uniqAssignees(tasks) {
    const set = new Set();
    (Array.isArray(tasks) ? tasks : []).forEach(t => { if ((t.担当者 || '').trim()) set.add(t.担当者.trim()); });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'ja'));
  }

  function sanitizeDOMId(text) {
    let id = '';
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95) {
        id += text[i];
      } else {
        id += '_' + c.toString(16);
      }
    }
    return id || '_';
  }

  global.TaskAppCommon = {
    createMockApi,
    ready,
    sanitizeTaskRecord,
    sanitizeTaskList,
    refetchTasks,
    normalizeStatePayload,
    normalizeStatusLabel,
    denormalizeStatusLabel,
    normalizeValidationValues,
    createPriorityHelper,
    setupDragViewportAutoScroll,
    parseISO: parseISODate,
    isCompletedStatus,
    getDueState,
    summarizeAssigneeWorkload,
    createWorkloadSummary,
    PRIORITY_DEFAULT_OPTIONS,
    DEFAULT_STATUSES,
    UNSET_STATUS_LABEL,
    getPriorityLevel,
    getDueFilterPreset,
    statusColor,
    toISODate,
    toLocaleDate,
    uniqAssignees,
    comparePriorityValues,
    sanitizeDOMId,
  };

  var _toastTimer = null;
  var _toastEl = null;

  function ensureToast() {
    if (_toastEl && _toastEl.isConnected) return _toastEl;
    _toastEl = document.getElementById('app-toast');
    if (!_toastEl) {
      _toastEl = document.createElement('div');
      _toastEl.id = 'app-toast';
      _toastEl.className = 'app-toast';
      _toastEl.setAttribute('aria-live', 'polite');
      _toastEl.setAttribute('aria-atomic', 'true');
      document.body.appendChild(_toastEl);
    }
    return _toastEl;
  }

  global.showToast = function (message, type, duration) {
    var el = ensureToast();
    if (_toastTimer) { clearTimeout(_toastTimer); _toastTimer = null; }
    el.textContent = message || '';
    el.className = 'app-toast app-toast--' + (type || 'info');
    el.hidden = false;
    var ms = Number(duration) > 0 ? Number(duration) : 3000;
    _toastTimer = setTimeout(function () {
      el.hidden = true;
      _toastTimer = null;
    }, ms);
  };

  var _loadingEl = null;

  function ensureLoading() {
    if (_loadingEl && _loadingEl.isConnected) return _loadingEl;
    _loadingEl = document.getElementById('app-loading');
    if (!_loadingEl) {
      _loadingEl = document.createElement('div');
      _loadingEl.id = 'app-loading';
      _loadingEl.className = 'app-loading';
      _loadingEl.setAttribute('aria-label', '処理中');
      _loadingEl.hidden = true;
      var spinner = document.createElement('div');
      spinner.className = 'app-loading-spinner';
      _loadingEl.appendChild(spinner);
      document.body.appendChild(_loadingEl);
    }
    return _loadingEl;
  }

  global.showLoading = function (label) {
    var el = ensureLoading();
    el.setAttribute('aria-label', label || '処理中');
    el.hidden = false;
  };

  global.hideLoading = function () {
    var el = ensureLoading();
    el.hidden = true;
  };
}(window));
