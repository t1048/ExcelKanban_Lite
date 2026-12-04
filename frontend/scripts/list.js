/* ===================== WBS ツリーリスト ===================== */
/*
 * タスクを入れ子 (WBS) のツリーとして一覧・編集する画面。
 *  - ▸/▾ で配下の展開・折りたたみ (状態はブラウザに保存)
 *  - 行のドラッグ＆ドロップ: 行の上端/下端 = 前後に移動、中央 = その行のサブタスクにする
 *  - 「＋」でサブタスクを連続入力 (Enter で次々に追加、Esc で終了) → タスクを素早く分割できる
 *  - キーボード: ↑↓ 選択 / ←→ 折りたたみ・展開 / Tab・Shift+Tab 一段下げる・上げる /
 *    Alt+↑↓ 並べ替え / Enter 編集 / Ctrl+Enter サブタスク追加 / Insert 同じ階層に追加 / Delete 削除
 */
const {
  sanitizeTaskList,
  refetchTasks,
  normalizeStatePayload,
  parseISO,
  getDueState,
  getPriorityLevel,
  comparePriorityValues,
} = window.TaskAppCommon;

const {
  hasInitialExcelLoadFlag,
  resetInitialExcelLoadFlag,
} = window.TaskAppRuntime || {};

const {
  applyValidationState,
  createPriorityHelper,
  normalizeStatusLabel,
  PRIORITY_DEFAULT_OPTIONS,
  UNSET_STATUS_LABEL,
} = window.TaskValidation || {};

const { createTaskPageBase } = window.TaskPageBase || {};
const { createExcelSyncHandlers } = window.TaskExcelSync || {};
const { createTaskModal } = window.TaskModalHelper || {};
const TaskTree = window.TaskTree;

let api;                  // 実際に使う API （後で差し替える）
let RUN_MODE = 'mock';    // 'mock' | 'pywebview'
let excelSyncHandlers = null;

/* ===================== 状態 ===================== */
const VALIDATION_COLUMNS = ["ステータス", "タスク", "担当者", "優先度", "期限", "備考"];
let STATUSES = [];
let TASKS = [];
let VALIDATIONS = {};
let SELECTED_ID = '';
let QUICK_ADD = null;     // { parentId, beforeId } サブタスク連続入力中の位置
let DRAG_ID = '';
let BUSY = false;
const priorityHelper = createPriorityHelper({
  getValidations: () => VALIDATIONS,
  defaultOptions: PRIORITY_DEFAULT_OPTIONS,
});

const WORKLOAD_IN_PROGRESS_KEYWORDS = ['進行', '作業中', 'inprogress', 'wip'];
const WORKLOAD_HEAVY_THRESHOLD = 5;
const CONTEXT_MENU_ID = 'wbs-context-menu';
const COLLAPSE_STORAGE_KEY = 'taskList.collapsed';

const STATUS_CLASS_MAP = new Map([
  ['進行中', 'status-pill--in-progress'],
  ['保留', 'status-pill--on-hold'],
  ['完了', 'status-pill--done'],
]);

function workloadInProgressCount(entry) {
  if (!entry || typeof entry !== 'object' || !entry.statusCounts) return 0;
  return Object.entries(entry.statusCounts).reduce((acc, [status, count]) => {
    const numeric = Number(count) || 0;
    if (numeric <= 0) return acc;
    const normalized = String(status ?? '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, '');
    if (!normalized) return acc;
    if (WORKLOAD_IN_PROGRESS_KEYWORDS.some(keyword => normalized.includes(keyword))) {
      return acc + numeric;
    }
    return acc;
  }, 0);
}

function workloadHighlightPredicate(entry) {
  return workloadInProgressCount(entry) > WORKLOAD_HEAVY_THRESHOLD;
}

const pageBase = typeof createTaskPageBase === 'function'
  ? createTaskPageBase({
    viewKey: 'kanban-list',
    headerOptions: {
      title: 'WBS・タスクリスト',
      currentView: 'list',
      onAdd: () => openCreate(),
      onSave: () => handleSaveToExcel(),
      onValidations: () => openValidationModal(),
      onReload: () => handleReloadFromExcel(),
    },
    onRender: () => renderList(),
    onInit: () => init(true),
    onRealtimeUpdate: (payload) => applyStateFromPayload(payload, { preserveFilters: true, fallbackToApi: false }),
    onSave: () => handleSaveToExcel(),
    onReload: () => handleReloadFromExcel(),
    onApiChanged: ({ api: nextApi, runMode }) => {
      api = nextApi;
      RUN_MODE = runMode;
      console.log('[list] run mode:', RUN_MODE);
    },
    getStatuses: () => STATUSES,
    highlightPredicate: (entry) => workloadHighlightPredicate(entry),
    logLabel: 'list',
  })
  : {
    headerController: window.TaskAppHeader?.initHeader?.({
      title: 'WBS・タスクリスト',
      currentView: 'list',
      onAdd: () => openCreate(),
      onSave: () => handleSaveToExcel(),
      onValidations: () => openValidationModal(),
      onReload: () => handleReloadFromExcel(),
    }),
    filterController: null,
    workloadSummary: null,
  };

const { filterController, workloadSummary, headerController } = pageBase;

if (typeof createExcelSyncHandlers === 'function') {
  excelSyncHandlers = createExcelSyncHandlers({
    apiAccessor: () => api,
    onAfterValidationSave: async ({ payload, response, closeModal }) => {
      const validationsInput = response?.validations ?? payload;
      const baseStatuses = Array.isArray(response?.statuses) ? response.statuses : STATUSES;
      if (Array.isArray(baseStatuses)) {
        STATUSES = baseStatuses;
      }

      const snapshot = applyValidationState({
        tasks: TASKS,
        statuses: STATUSES,
        validations: validationsInput,
      }) || {};

      if (Array.isArray(snapshot.tasks)) {
        TASKS = snapshot.tasks;
      }
      if (Array.isArray(snapshot.statuses) && snapshot.statuses.length > 0) {
        STATUSES = snapshot.statuses;
      }
      if (snapshot.validations && typeof snapshot.validations === 'object') {
        VALIDATIONS = snapshot.validations;
      }

      refreshFilterData();

      if (typeof closeModal === 'function') {
        closeModal();
      }

      renderList();
    },
  });
}

function updateHeaderDueSummary(tasks) {
  if (headerController && typeof headerController.updateDueSummary === 'function') {
    headerController.updateDueSummary(tasks);
  } else {
    window.TaskAppHeader?.updateDueSummary(tasks);
  }
}

function refreshFilterData(preserve = true) {
  filterController?.updateData({
    tasks: TASKS,
    statuses: STATUSES,
    validations: VALIDATIONS,
    preserveStatusSelection: preserve,
  });
}

const STATUS_SORT_SEQUENCE = ['', UNSET_STATUS_LABEL, '未着手', '進行中', '完了', '保留中'];

const TABLE_COLUMN_CONFIG = [
  { key: 'wbs', label: 'WBS', width: 90, minWidth: 70, sortable: false },
  { key: 'task', label: 'タスク', sortable: true, className: 'col-task', width: 380, minWidth: 260 },
  { key: 'progress', label: '進捗', width: 150, minWidth: 120, sortable: true },
  { key: 'status', label: 'ステータス', width: 140, minWidth: 120, sortable: true },
  { key: 'assignee', label: '担当者', width: 140, minWidth: 110, sortable: true },
  { key: 'priority', label: '優先度', width: 120, minWidth: 100, sortable: true },
  { key: 'due', label: '期限', width: 190, minWidth: 140, sortable: true },
  { key: 'notes', label: '備考', sortable: false, className: 'col-notes', minWidth: 240 }
];

const COLUMN_CONFIG_BY_KEY = new Map();
TABLE_COLUMN_CONFIG.forEach((col, index) => {
  col.index = index;
  COLUMN_CONFIG_BY_KEY.set(col.key, col);
});

const COLUMN_WIDTH_STORAGE_KEY = 'taskList.columnWidths';
let COLUMN_WIDTHS = loadColumnWidths();

let horizontalScrollInitialized = false;
let horizontalScrollSyncing = false;
let horizontalScrollElements = null;
let pendingHorizontalScrollbarUpdate = false;

function getHorizontalScrollElements() {
  if (horizontalScrollElements) {
    const { scroller, bar, inner } = horizontalScrollElements;
    if (scroller?.isConnected && bar?.isConnected && inner?.isConnected) {
      return horizontalScrollElements;
    }
  }
  const scroller = document.getElementById('list-panel-scroll');
  const bar = document.getElementById('list-scrollbar');
  const inner = document.getElementById('list-scrollbar-inner');
  if (!scroller || !bar || !inner) {
    horizontalScrollElements = null;
    return null;
  }
  horizontalScrollElements = { scroller, bar, inner };
  return horizontalScrollElements;
}

function ensureHorizontalScrollBindings() {
  const elements = getHorizontalScrollElements();
  if (!elements) return null;
  if (!horizontalScrollInitialized) {
    const { scroller, bar } = elements;
    const syncFromScroller = () => {
      if (horizontalScrollSyncing) return;
      horizontalScrollSyncing = true;
      bar.scrollLeft = scroller.scrollLeft;
      window.requestAnimationFrame(() => {
        horizontalScrollSyncing = false;
      });
    };
    const syncFromBar = () => {
      if (horizontalScrollSyncing) return;
      horizontalScrollSyncing = true;
      scroller.scrollLeft = bar.scrollLeft;
      window.requestAnimationFrame(() => {
        horizontalScrollSyncing = false;
      });
    };
    scroller.addEventListener('scroll', syncFromScroller, { passive: true });
    bar.addEventListener('scroll', syncFromBar, { passive: true });
    horizontalScrollInitialized = true;
  }
  return elements;
}

function updateHorizontalScrollbar(table) {
  const elements = ensureHorizontalScrollBindings();
  if (!elements) return;
  const { scroller, bar, inner } = elements;
  const tableWidth = table?.scrollWidth ?? 0;
  const scrollerWidth = scroller?.scrollWidth ?? 0;
  const maxWidth = Math.max(tableWidth, scrollerWidth, bar.clientWidth);
  inner.style.width = `${Math.max(0, Math.round(maxWidth))}px`;

  const currentLeft = scroller.scrollLeft;
  horizontalScrollSyncing = true;
  if (Math.abs(bar.scrollLeft - currentLeft) > 1) {
    bar.scrollLeft = currentLeft;
  }
  window.requestAnimationFrame(() => {
    horizontalScrollSyncing = false;
  });

  if (maxWidth <= bar.clientWidth + 1) {
    bar.classList.add('is-scroll-disabled');
  } else {
    bar.classList.remove('is-scroll-disabled');
  }
}

function scheduleHorizontalScrollbarUpdate() {
  if (pendingHorizontalScrollbarUpdate) return;
  pendingHorizontalScrollbarUpdate = true;
  window.requestAnimationFrame(() => {
    pendingHorizontalScrollbarUpdate = false;
    const table = document.querySelector('#list-container table.task-list');
    updateHorizontalScrollbar(table || null);
  });
}

function numericWidth(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function getColumnMinWidth(col) {
  if (!col) return 60;
  if (typeof col.minWidth === 'number' && Number.isFinite(col.minWidth)) {
    return col.minWidth;
  }
  const parsed = numericWidth(col.minWidth);
  return Number.isFinite(parsed) ? parsed : 60;
}

function getStoredColumnWidth(columnKey) {
  if (!COLUMN_WIDTHS || typeof COLUMN_WIDTHS !== 'object') return undefined;
  const value = COLUMN_WIDTHS[columnKey];
  const numeric = numericWidth(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
}

function setStoredColumnWidth(columnKey, value) {
  const numeric = numericWidth(value);
  if (!Number.isFinite(numeric)) return;
  if (!COLUMN_WIDTHS || typeof COLUMN_WIDTHS !== 'object') {
    COLUMN_WIDTHS = {};
  }
  COLUMN_WIDTHS[columnKey] = Math.max(0, Math.round(numeric));
}

function loadColumnWidths() {
  try {
    const raw = window.localStorage?.getItem(COLUMN_WIDTH_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const result = {};
    Object.entries(parsed).forEach(([key, value]) => {
      const numeric = numericWidth(value);
      if (Number.isFinite(numeric) && numeric > 0) {
        result[key] = Math.round(numeric);
      }
    });
    return result;
  } catch (err) {
    console.warn('[list] failed to load column widths', err);
    return {};
  }
}

function saveColumnWidths() {
  try {
    window.localStorage?.setItem(COLUMN_WIDTH_STORAGE_KEY, JSON.stringify(COLUMN_WIDTHS || {}));
  } catch (err) {
    console.warn('[list] failed to save column widths', err);
  }
}

function getEffectiveColumnWidth(columnKey) {
  const column = COLUMN_CONFIG_BY_KEY.get(columnKey);
  const stored = getStoredColumnWidth(columnKey);
  if (Number.isFinite(stored)) return stored;
  if (column?.width !== undefined) {
    const numeric = numericWidth(column.width);
    if (Number.isFinite(numeric)) return numeric;
  }
  return undefined;
}

function applyColumnBaseStyles(cell, columnKey) {
  const column = COLUMN_CONFIG_BY_KEY.get(columnKey);
  if (!column) return;
  cell.classList.add(`col-${columnKey}`);
  const minWidth = getColumnMinWidth(column);
  if (Number.isFinite(minWidth) && minWidth > 0) {
    cell.style.minWidth = `${minWidth}px`;
  }
  const width = getEffectiveColumnWidth(columnKey);
  if (Number.isFinite(width) && width > 0) {
    cell.style.width = `${width}px`;
  }
}

function applyColumnWidth(table, columnKey, width) {
  const column = COLUMN_CONFIG_BY_KEY.get(columnKey);
  if (!column) return;
  const minWidth = getColumnMinWidth(column);
  const normalized = Math.max(minWidth, Math.round(width));
  const px = `${normalized}px`;

  const headerCell = table.querySelector(`thead th[data-column-key="${columnKey}"]`);
  if (headerCell) {
    headerCell.style.width = px;
    headerCell.style.minWidth = `${minWidth}px`;
  }

  const colElement = table.querySelector(`col[data-column-key="${columnKey}"]`);
  if (colElement) {
    colElement.style.width = px;
  }

  table.querySelectorAll(`tbody tr`).forEach(row => {
    const cell = row.children[column.index];
    if (cell) {
      cell.style.width = px;
      cell.style.minWidth = `${minWidth}px`;
    }
  });
}

let columnResizeState = null;

function startColumnResize(ev, table, columnKey) {
  if (ev.button !== undefined && ev.button !== 0) return;
  const column = COLUMN_CONFIG_BY_KEY.get(columnKey);
  if (!column) return;
  if (typeof ev.preventDefault === 'function') ev.preventDefault();
  if (typeof ev.stopPropagation === 'function') ev.stopPropagation();

  const clientX = typeof ev.clientX === 'number' ? ev.clientX : (ev.touches?.[0]?.clientX ?? 0);
  const headerCell = table.querySelector(`thead th[data-column-key="${columnKey}"]`);
  const startWidth = headerCell ? headerCell.getBoundingClientRect().width : getEffectiveColumnWidth(columnKey) || getColumnMinWidth(column);

  columnResizeState = {
    table,
    columnKey,
    startX: clientX,
    startWidth,
    minWidth: getColumnMinWidth(column),
    lastWidth: startWidth,
  };

  const usePointerEvents = 'PointerEvent' in window;
  if (usePointerEvents) {
    document.addEventListener('pointermove', handleColumnResizeMove);
    document.addEventListener('pointerup', handleColumnResizeEnd);
    document.addEventListener('pointercancel', handleColumnResizeEnd);
  } else {
    document.addEventListener('mousemove', handleColumnResizeMove);
    document.addEventListener('mouseup', handleColumnResizeEnd);
    document.addEventListener('touchmove', handleColumnResizeMove, { passive: false });
    document.addEventListener('touchend', handleColumnResizeEnd);
    document.addEventListener('touchcancel', handleColumnResizeEnd);
  }
  document.body.classList.add('is-column-resizing');
}

function handleColumnResizeMove(ev) {
  if (!columnResizeState) return;
  if ('buttons' in ev && ev.buttons === 0) {
    handleColumnResizeEnd(ev);
    return;
  }
  if (typeof ev.preventDefault === 'function') ev.preventDefault();
  const clientX = typeof ev.clientX === 'number' ? ev.clientX : (ev.touches?.[0]?.clientX ?? columnResizeState.startX);
  const delta = clientX - columnResizeState.startX;
  const nextWidth = Math.max(columnResizeState.minWidth, columnResizeState.startWidth + delta);
  applyColumnWidth(columnResizeState.table, columnResizeState.columnKey, nextWidth);
  columnResizeState.lastWidth = nextWidth;
  scheduleHorizontalScrollbarUpdate();
}

function handleColumnResizeEnd() {
  if (!columnResizeState) return;
  if ('PointerEvent' in window) {
    document.removeEventListener('pointermove', handleColumnResizeMove);
    document.removeEventListener('pointerup', handleColumnResizeEnd);
    document.removeEventListener('pointercancel', handleColumnResizeEnd);
  } else {
    document.removeEventListener('mousemove', handleColumnResizeMove);
    document.removeEventListener('mouseup', handleColumnResizeEnd);
    document.removeEventListener('touchmove', handleColumnResizeMove);
    document.removeEventListener('touchend', handleColumnResizeEnd);
    document.removeEventListener('touchcancel', handleColumnResizeEnd);
  }
  document.body.classList.remove('is-column-resizing');

  if (Number.isFinite(columnResizeState.lastWidth)) {
    setStoredColumnWidth(columnResizeState.columnKey, columnResizeState.lastWidth);
    saveColumnWidths();
  }
  scheduleHorizontalScrollbarUpdate();
  columnResizeState = null;
}

let SORT_STATE = [];

function normalizedText(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function compareLocaleStrings(a, b) {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  return a.localeCompare(b, 'ja');
}

function statusSortWeight(name) {
  const normalized = normalizeStatusLabel(name);
  const idx = STATUSES.indexOf(normalized);
  if (idx >= 0) return idx;
  const legacyIdx = STATUS_SORT_SEQUENCE.indexOf(normalized);
  return legacyIdx >= 0 ? 50 + legacyIdx : 100;
}

function compareDueValues(a, b) {
  const da = parseISO(effectiveDue(a));
  const db = parseISO(effectiveDue(b));
  if (da && db) return da.getTime() - db.getTime();
  if (da) return -1;
  if (db) return 1;
  return 0;
}

const SORT_COMPARATORS = {
  task: (a, b) => compareLocaleStrings(normalizedText(a?.タスク), normalizedText(b?.タスク)),
  progress: (a, b) => (a?.progress?.ratio ?? 0) - (b?.progress?.ratio ?? 0),
  status: (a, b) => {
    const diff = statusSortWeight(a?.ステータス) - statusSortWeight(b?.ステータス);
    if (diff !== 0) return diff;
    return normalizeStatusLabel(a?.ステータス).localeCompare(normalizeStatusLabel(b?.ステータス), 'ja');
  },
  assignee: (a, b) => compareLocaleStrings(normalizedText(a?.担当者), normalizedText(b?.担当者)),
  priority: (a, b) => comparePriorityValues(a?.優先度, b?.優先度),
  due: compareDueValues,
};

/** 自身に期限が無い親タスクは、配下で最も遅い期限を期限とみなす */
function effectiveDue(task) {
  return String(task?.期限 || task?.rollupDue || '');
}

/* ===================== 折りたたみ状態 ===================== */
let COLLAPSED = loadCollapsed();

function loadCollapsed() {
  try {
    const raw = window.localStorage?.getItem(COLLAPSE_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.map(String) : []);
  } catch (_) {
    return new Set();
  }
}

function saveCollapsed() {
  try {
    window.localStorage?.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify(Array.from(COLLAPSED)));
  } catch (_) { /* noop */ }
}

function setCollapsed(id, collapsed) {
  if (!id) return;
  if (collapsed) COLLAPSED.add(id); else COLLAPSED.delete(id);
  saveCollapsed();
  renderList();
}

function expandAll() {
  COLLAPSED = new Set();
  saveCollapsed();
  renderList();
}

/** level 階層目 (1 始まり) まで表示する。0 はすべて折りたたむ */
function expandToLevel(level) {
  COLLAPSED = new Set(TASKS.filter(t => t.hasChildren && (t.level ?? 0) >= level - 1).map(t => t.id));
  if (level <= 0) COLLAPSED = new Set(TASKS.filter(t => t.hasChildren).map(t => t.id));
  saveCollapsed();
  renderList();
}

/* ===================== データ読み込み ===================== */
async function applyStateFromPayload(payload, options = {}) {
  const { preserveFilters = true, fallbackToApi = true } = options;
  const data = normalizeStatePayload(payload);

  if (Array.isArray(data.tasks)) {
    TASKS = sanitizeTaskList(data.tasks);
  }
  if (Array.isArray(data.statuses)) {
    STATUSES = data.statuses;
  }

  let validationPayload = data.validations ?? VALIDATIONS;
  if (!data.validations && fallbackToApi && typeof api?.get_validations === 'function') {
    try {
      validationPayload = await api.get_validations();
    } catch (err) {
      console.warn('get_validations failed:', err);
    }
  }

  const snapshot = applyValidationState({
    tasks: TASKS,
    statuses: STATUSES,
    validations: validationPayload,
  }) || {};
  TASKS = Array.isArray(snapshot.tasks) ? snapshot.tasks : TASKS;
  STATUSES = Array.isArray(snapshot.statuses) ? snapshot.statuses : STATUSES;
  VALIDATIONS = snapshot.validations && typeof snapshot.validations === 'object'
    ? snapshot.validations
    : VALIDATIONS;

  refreshFilterData(preserveFilters);
  renderList();
}

async function init(force = false) {
  let payload = {};
  if (force) {
    const isPywebview = RUN_MODE === 'pywebview';
    let loadedViaReload = false;
    if (isPywebview && !hasInitialExcelLoadFlag?.() && typeof api.reload_from_excel === 'function') {
      try {
        payload = normalizeStatePayload(await api.reload_from_excel());
        loadedViaReload = true;
      } catch (e) {
        console.warn('reload_from_excel failed, fallback to get_*', e);
        payload = {};
      }
    }

    if (isPywebview && !loadedViaReload && typeof api.get_state_snapshot === 'function') {
      try {
        payload = normalizeStatePayload(await api.get_state_snapshot());
      } catch (err) {
        console.warn('get_state_snapshot failed:', err);
      }
    }

    if (!Array.isArray(payload.tasks) && typeof api.get_tasks === 'function') {
      try {
        payload.tasks = await api.get_tasks();
      } catch (err) {
        console.error('get_tasks failed:', err);
      }
    }

    if (!Array.isArray(payload.statuses) && typeof api.get_statuses === 'function') {
      try {
        payload.statuses = await api.get_statuses();
      } catch (err) {
        console.error('get_statuses failed:', err);
      }
    }
  }

  await applyStateFromPayload(payload, { preserveFilters: true, fallbackToApi: true });
}

/** 構造を変える API 呼び出しを行い、一覧を取り直して再描画する */
async function runTreeOperation(label, fn, { select } = {}) {
  if (BUSY) return null;
  BUSY = true;
  try {
    const result = await fn();
    TASKS = await refetchTasks(api, TASKS);
    if (select) SELECTED_ID = String(select);
    else if (result && result.id) SELECTED_ID = String(result.id);
    refreshFilterData();
    renderList();
    return result;
  } catch (err) {
    window.showToast?.(`${label}できませんでした: ${err?.message || err}`, 'error', 4000);
    return null;
  } finally {
    BUSY = false;
  }
}

/* ===================== ツリー表示用の行を組み立てる ===================== */
function buildVisibleRows() {
  const matched = getFilteredTasks();
  const entries = TaskTree.withAncestors(TASKS, matched);
  const activeSorts = SORT_STATE.filter(entry => SORT_COMPARATORS[entry.key]);

  // 表示対象を親ごとにまとめ、並べ替えは兄弟の中だけで行う (階層は崩さない)
  const visibleIds = new Set(entries.map(e => e.task.id));
  const contextIds = new Set(entries.filter(e => e.context).map(e => e.task.id));
  const childrenOf = new Map();
  entries.forEach(({ task }) => {
    const pid = visibleIds.has(task.parentId) ? task.parentId : '';
    if (!childrenOf.has(pid)) childrenOf.set(pid, []);
    childrenOf.get(pid).push(task);
  });
  if (activeSorts.length > 0) {
    childrenOf.forEach(list => list.sort((a, b) => {
      for (const entry of activeSorts) {
        const result = SORT_COMPARATORS[entry.key](a, b);
        if (result !== 0) return entry.direction === 'asc' ? result : -result;
      }
      return 0;
    }));
  }

  const rows = [];
  const walk = (pid) => {
    (childrenOf.get(pid) || []).forEach(task => {
      rows.push({ task, context: contextIds.has(task.id) });
      if (!COLLAPSED.has(task.id)) walk(task.id);
    });
  };
  walk('');
  return { rows, matched };
}

/* ===================== レンダリング ===================== */
function renderList() {
  const container = document.getElementById('list-container');
  if (!container) return;
  hideContextMenu();

  const scroller = document.getElementById('list-panel-scroll');
  const prevScrollTop = scroller ? scroller.scrollTop : 0;

  const { rows, matched } = buildVisibleRows();
  buildAssigneeWorkload(matched);
  updateToolbarState();

  container.innerHTML = '';

  if (rows.length === 0 && !QUICK_ADD) {
    const empty = document.createElement('div');
    empty.className = 'empty-message';
    if (TASKS.length === 0) {
      empty.innerHTML = '';
      const p = document.createElement('p');
      p.textContent = 'タスクがありません。最上位のタスク (成果物・フェーズなど) を追加し、「＋」でサブタスクに分割していきましょう。';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-success';
      btn.textContent = '＋ 最上位のタスクを追加';
      btn.addEventListener('click', () => startQuickAdd('', null));
      empty.appendChild(p);
      empty.appendChild(btn);
    } else {
      empty.textContent = '該当するタスクはありません。';
    }
    container.appendChild(empty);
    updateHorizontalScrollbar(null);
    updateHeaderDueSummary(matched);
    return;
  }

  const table = document.createElement('table');
  table.className = 'task-list wbs-tree';
  table.tabIndex = 0;
  table.setAttribute('role', 'treegrid');
  table.setAttribute('aria-label', 'WBS タスク一覧');

  const colgroup = document.createElement('colgroup');
  TABLE_COLUMN_CONFIG.forEach(col => {
    const colEl = document.createElement('col');
    colEl.dataset.columnKey = col.key;
    const width = getEffectiveColumnWidth(col.key);
    if (Number.isFinite(width) && width > 0) {
      colEl.style.width = `${width}px`;
    }
    colgroup.appendChild(colEl);
  });
  table.appendChild(colgroup);

  const thead = document.createElement('thead');
  const headerRow = document.createElement('tr');
  TABLE_COLUMN_CONFIG.forEach(col => {
    const th = document.createElement('th');
    th.dataset.columnKey = col.key;
    applyColumnBaseStyles(th, col.key);
    if (col.className) th.classList.add(col.className);
    th.textContent = col.label;
    if (col.sortable) {
      th.classList.add('sortable');
      th.setAttribute('aria-sort', 'none');
      th.tabIndex = 0;
      th.title = '同じ階層の中で並べ替えます';
      th.addEventListener('click', () => handleSortToggle(col.key));
      th.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          handleSortToggle(col.key);
        }
      });
    }
    th.classList.add('resizable');
    const resizer = document.createElement('div');
    resizer.className = 'column-resizer';
    resizer.title = '列幅を変更';
    if ('PointerEvent' in window) {
      resizer.addEventListener('pointerdown', (ev) => startColumnResize(ev, table, col.key));
    } else {
      resizer.addEventListener('mousedown', (ev) => startColumnResize(ev, table, col.key));
      resizer.addEventListener('touchstart', (ev) => startColumnResize(ev, table, col.key), { passive: false });
    }
    resizer.addEventListener('click', (ev) => ev.stopPropagation());
    th.appendChild(resizer);
    headerRow.appendChild(th);
  });
  thead.appendChild(headerRow);
  table.appendChild(thead);
  applySortHeaderState(thead);

  const tbody = document.createElement('tbody');
  let quickAddInserted = false;
  rows.forEach(({ task, context }, idx) => {
    tbody.appendChild(createTaskRow(task, context));
    if (QUICK_ADD && !quickAddInserted && shouldInsertQuickAddAfter(rows, idx)) {
      tbody.appendChild(createQuickAddRow());
      quickAddInserted = true;
    }
  });
  if (QUICK_ADD && !quickAddInserted) {
    tbody.appendChild(createQuickAddRow());
  }
  table.appendChild(tbody);
  table.addEventListener('keydown', handleTableKeydown);
  container.appendChild(table);

  if (scroller) scroller.scrollTop = prevScrollTop;
  updateHorizontalScrollbar(table);
  updateHeaderDueSummary(matched);

  const quickInput = container.querySelector('.quick-add-input');
  if (quickInput) {
    quickInput.focus();
  } else if (SELECTED_ID) {
    const selectedRow = tbody.querySelector(`tr[data-id="${CSS.escape(SELECTED_ID)}"]`);
    if (selectedRow && document.activeElement === document.body) {
      table.focus({ preventScroll: true });
    }
  }
}

/** クイック追加の入力行を、追加先の親の配下 (表示上の最後の子孫) の直後に置く */
function shouldInsertQuickAddAfter(rows, idx) {
  const { parentId, beforeId } = QUICK_ADD;
  const current = rows[idx].task;
  const next = rows[idx + 1]?.task;
  if (beforeId) {
    return next ? next.id === beforeId : false;
  }
  if (!parentId) {
    return !next;
  }
  const inSubtree = (task) => task && (task.id === parentId || (task.ancestorIds || []).includes(parentId));
  return inSubtree(current) && !inSubtree(next);
}

function createTaskRow(task, context) {
  const tr = document.createElement('tr');
  tr.dataset.no = String(task.No || '');
  tr.dataset.id = String(task.id || '');
  tr.dataset.level = String(task.level ?? 0);
  tr.classList.add(`wbs-level-${Math.min(task.level ?? 0, 5)}`);
  tr.setAttribute('aria-level', String((task.level ?? 0) + 1));
  if (task.hasChildren) {
    tr.classList.add('is-parent');
    tr.setAttribute('aria-expanded', COLLAPSED.has(task.id) ? 'false' : 'true');
  }
  if (context) tr.classList.add('is-context');
  if (task.id === SELECTED_ID) tr.classList.add('is-selected');
  tr.draggable = true;

  tr.addEventListener('click', () => selectRow(task.id));
  tr.addEventListener('dblclick', () => openEdit(task.No));
  tr.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    selectRow(task.id);
    showContextMenu(event, task);
  });
  bindRowDragAndDrop(tr, task);

  const wbsTd = document.createElement('td');
  applyColumnBaseStyles(wbsTd, 'wbs');
  wbsTd.classList.add('wbs-number');
  wbsTd.textContent = task.wbs || '';
  wbsTd.title = `No.${task.No}`;
  tr.appendChild(wbsTd);

  const titleTd = document.createElement('td');
  applyColumnBaseStyles(titleTd, 'task');
  titleTd.classList.add('task-cell', 'col-task');
  const inner = document.createElement('div');
  inner.className = 'tree-cell';
  inner.style.setProperty('--wbs-level', String(task.level ?? 0));

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'tree-toggle';
  if (task.hasChildren) {
    const collapsed = COLLAPSED.has(task.id);
    toggle.textContent = collapsed ? '▸' : '▾';
    toggle.title = collapsed ? '展開' : '折りたたむ';
    toggle.setAttribute('aria-label', toggle.title);
    toggle.addEventListener('click', (ev) => {
      ev.stopPropagation();
      setCollapsed(task.id, !COLLAPSED.has(task.id));
    });
  } else {
    toggle.classList.add('is-leaf');
    toggle.tabIndex = -1;
    toggle.setAttribute('aria-hidden', 'true');
  }
  inner.appendChild(toggle);

  const title = document.createElement('span');
  title.className = 'tree-title';
  title.textContent = task.タスク || '(無題)';
  inner.appendChild(title);

  if (task.hasChildren) {
    const count = document.createElement('span');
    count.className = 'tree-count';
    count.textContent = `${task.childIds.length}`;
    count.title = `直下のサブタスク ${task.childIds.length} 件`;
    inner.appendChild(count);
  }

  const actions = document.createElement('span');
  actions.className = 'row-actions';
  actions.appendChild(createRowAction('＋', 'サブタスクを追加 (Ctrl+Enter)', () => startQuickAdd(task.id, null)));
  actions.appendChild(createRowAction('⇤', '一段上げる (Shift+Tab)', () => outdentTask(task)));
  actions.appendChild(createRowAction('⇥', '一段下げる (Tab)', () => indentTask(task)));
  actions.appendChild(createRowAction('⋯', 'その他の操作', (ev) => showContextMenu(ev, task)));
  inner.appendChild(actions);

  titleTd.appendChild(inner);
  tr.appendChild(titleTd);

  const progressTd = document.createElement('td');
  applyColumnBaseStyles(progressTd, 'progress');
  if (task.hasChildren) {
    progressTd.appendChild(renderProgress(task));
  }
  tr.appendChild(progressTd);

  const statusTd = document.createElement('td');
  applyColumnBaseStyles(statusTd, 'status');
  const statusPill = document.createElement('span');
  statusPill.className = 'status-pill';
  const statusLabel = normalizeStatusLabel(task.ステータス);
  statusPill.textContent = statusLabel;
  const statusClass = STATUS_CLASS_MAP.get(statusLabel);
  if (statusClass) {
    statusPill.classList.add(statusClass);
  }
  statusTd.appendChild(statusPill);
  tr.appendChild(statusTd);

  const assigneeTd = document.createElement('td');
  applyColumnBaseStyles(assigneeTd, 'assignee');
  assigneeTd.textContent = (task.担当者 || '').trim();
  tr.appendChild(assigneeTd);

  const priorityTd = document.createElement('td');
  applyColumnBaseStyles(priorityTd, 'priority');
  if (task.優先度 !== undefined && task.優先度 !== null && String(task.優先度).trim() !== '') {
    const pill = document.createElement('span');
    pill.className = 'priority-pill';
    pill.textContent = `${task.優先度}`;
    const priorityLevel = getPriorityLevel(task.優先度);
    if (priorityLevel && priorityLevel !== 'unset' && priorityLevel !== 'custom') {
      pill.classList.add(`priority-pill--${priorityLevel}`);
    }
    priorityTd.appendChild(pill);
  }
  tr.appendChild(priorityTd);

  const dueTd = document.createElement('td');
  applyColumnBaseStyles(dueTd, 'due');
  if (task.期限) {
    const due = document.createElement('span');
    due.className = 'due-badge';
    let label = task.期限;
    const state = getDueState(task);
    if (state) {
      if (state.level === 'overdue') due.classList.add('due-overdue');
      if (state.level === 'warning') due.classList.add('due-warning');
      label += `（${state.label}）`;
    }
    due.textContent = label;
    dueTd.appendChild(due);
    if (task.hasChildren && task.rollupDue && task.rollupDue > task.期限) {
      const warn = document.createElement('div');
      warn.className = 'due-rollup due-rollup--late';
      warn.textContent = `配下の最遅: ${task.rollupDue}`;
      warn.title = 'サブタスクの期限が、このタスクの期限を超えています';
      dueTd.appendChild(warn);
    }
  } else if (task.hasChildren && task.rollupDue) {
    const rollup = document.createElement('span');
    rollup.className = 'due-rollup';
    rollup.textContent = task.rollupStartDue && task.rollupStartDue !== task.rollupDue
      ? `${task.rollupStartDue} 〜 ${task.rollupDue}`
      : `〜 ${task.rollupDue}`;
    rollup.title = '配下のタスクの期限から集計';
    dueTd.appendChild(rollup);
  }
  tr.appendChild(dueTd);

  const notesTd = document.createElement('td');
  applyColumnBaseStyles(notesTd, 'notes');
  notesTd.classList.add('notes-cell', 'col-notes');
  notesTd.textContent = task.備考 || '';
  tr.appendChild(notesTd);

  return tr;
}

function createRowAction(label, title, handler) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'row-action';
  btn.textContent = label;
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    handler(ev);
  });
  btn.addEventListener('dblclick', ev => ev.stopPropagation());
  return btn;
}

function renderProgress(task) {
  const p = task.progress || { done: 0, total: 0, ratio: 0 };
  const pct = Math.round((p.ratio || 0) * 100);
  const wrap = document.createElement('div');
  wrap.className = 'wbs-progress';
  wrap.title = `配下の末端タスク ${p.total} 件中 ${p.done} 件完了`;
  const bar = document.createElement('div');
  bar.className = 'wbs-progress-bar';
  const fill = document.createElement('div');
  fill.className = 'wbs-progress-fill';
  fill.style.width = `${pct}%`;
  bar.appendChild(fill);
  const label = document.createElement('span');
  label.className = 'wbs-progress-label';
  label.textContent = `${pct}% (${p.done}/${p.total})`;
  wrap.appendChild(bar);
  wrap.appendChild(label);
  return wrap;
}

/* ===================== クイック追加 (タスクの分割) ===================== */
function startQuickAdd(parentId, beforeId) {
  QUICK_ADD = { parentId: parentId || '', beforeId: beforeId || '' };
  if (parentId && COLLAPSED.has(parentId)) {
    COLLAPSED.delete(parentId);
    saveCollapsed();
  }
  renderList();
}

function stopQuickAdd() {
  QUICK_ADD = null;
  renderList();
}

function createQuickAddRow() {
  const parent = QUICK_ADD.parentId ? TASKS.find(t => t.id === QUICK_ADD.parentId) : null;
  const level = parent ? (parent.level ?? 0) + 1 : 0;
  const tr = document.createElement('tr');
  tr.className = 'quick-add-row';
  const td = document.createElement('td');
  td.colSpan = TABLE_COLUMN_CONFIG.length;
  const inner = document.createElement('div');
  inner.className = 'tree-cell quick-add-cell';
  inner.style.setProperty('--wbs-level', String(level));
  const wbsSpacer = document.createElement('span');
  wbsSpacer.className = 'quick-add-target';
  wbsSpacer.textContent = parent ? `「${parent.タスク}」のサブタスク:` : '最上位のタスク:';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'quick-add-input';
  input.placeholder = 'タスク名を入力して Enter（続けて入力できます / Esc で終了）';
  const hint = document.createElement('span');
  hint.className = 'quick-add-hint';
  hint.textContent = 'Enter: 追加 / Esc: 終了';
  input.addEventListener('keydown', async (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      stopQuickAdd();
      return;
    }
    if (ev.key === 'Enter') {
      ev.preventDefault();
      const title = input.value.trim();
      if (!title) {
        stopQuickAdd();
        return;
      }
      const payload = {
        タスク: title,
        ステータス: STATUSES[0] || '未着手',
        担当者: parent ? parent.担当者 || '' : '',
        優先度: priorityHelper.getDefaultValue(),
        parentId: QUICK_ADD.parentId,
      };
      if (QUICK_ADD.beforeId) payload.beforeId = QUICK_ADD.beforeId;
      await runTreeOperation('追加', () => api.add_task(payload));
    }
  });
  input.addEventListener('blur', () => {
    window.setTimeout(() => {
      if (QUICK_ADD && document.activeElement !== input && !input.value.trim() && !BUSY) {
        stopQuickAdd();
      }
    }, 150);
  });
  inner.appendChild(wbsSpacer);
  inner.appendChild(input);
  inner.appendChild(hint);
  td.appendChild(inner);
  tr.appendChild(td);
  return tr;
}

/* ===================== 階層操作 ===================== */
function findTask(id) {
  return TASKS.find(t => t.id === id) || null;
}

function siblingsOf(task) {
  return TaskTree.build(TASKS).children(task.parentId || '');
}

function indentTask(task) {
  return runTreeOperation('一段下げることが', () => api.indent_task(task.id), { select: task.id });
}

function outdentTask(task) {
  return runTreeOperation('一段上げることが', () => api.outdent_task(task.id), { select: task.id });
}

function moveTaskBy(task, delta) {
  const siblings = siblingsOf(task);
  const idx = siblings.findIndex(t => t.id === task.id);
  if (idx < 0) return null;
  let before = null;
  if (delta < 0) {
    if (idx === 0) return null;
    before = siblings[idx - 1].id;
  } else {
    if (idx >= siblings.length - 1) return null;
    before = siblings[idx + 2]?.id || null;
  }
  return runTreeOperation('移動', () => api.move_task_node(task.id, task.parentId || null, before), { select: task.id });
}

async function deleteTask(task) {
  const descendants = TaskTree.build(TASKS).descendantsOf(task.id).length;
  const message = descendants > 0
    ? `「${task.タスク}」と配下のタスク ${descendants} 件を削除しますか？`
    : `「${task.タスク}」を削除しますか？`;
  if (!window.confirm(message)) return;
  const visible = buildVisibleRows().rows.map(r => r.task.id);
  const idx = visible.indexOf(task.id);
  const nextSelect = visible.slice(idx + 1).find(id => !(findTask(id)?.ancestorIds || []).includes(task.id))
    || visible[idx - 1] || '';
  await runTreeOperation('削除', async () => {
    const ok = await api.delete_task(task.id);
    if (!ok) throw new Error('対象が見つかりません');
    return null;
  }, { select: nextSelect });
}

/* ===================== 選択・キーボード操作 ===================== */
function selectRow(id) {
  SELECTED_ID = id || '';
  document.querySelectorAll('#list-container tr.is-selected').forEach(tr => tr.classList.remove('is-selected'));
  if (!SELECTED_ID) return;
  const tr = document.querySelector(`#list-container tr[data-id="${CSS.escape(SELECTED_ID)}"]`);
  if (tr) {
    tr.classList.add('is-selected');
    tr.scrollIntoView({ block: 'nearest' });
  }
}

function handleTableKeydown(ev) {
  if (ev.target && ev.target.closest('input, textarea, select')) return;
  if (document.querySelector('.modal.open')) return;
  const rows = buildVisibleRows().rows.map(r => r.task);
  if (rows.length === 0) return;
  let idx = rows.findIndex(t => t.id === SELECTED_ID);
  const task = idx >= 0 ? rows[idx] : null;

  const handled = () => { ev.preventDefault(); ev.stopPropagation(); };

  if (ev.key === 'ArrowDown' && !ev.altKey) {
    handled();
    selectRow(rows[Math.min(rows.length - 1, idx + 1)]?.id);
    return;
  }
  if (ev.key === 'ArrowUp' && !ev.altKey) {
    handled();
    selectRow(rows[Math.max(0, idx - 1)]?.id);
    return;
  }
  if (!task) return;
  if (ev.key === 'ArrowRight') {
    handled();
    if (task.hasChildren && COLLAPSED.has(task.id)) setCollapsed(task.id, false);
    else if (task.hasChildren) selectRow(rows[idx + 1]?.id);
  } else if (ev.key === 'ArrowLeft') {
    handled();
    if (task.hasChildren && !COLLAPSED.has(task.id)) setCollapsed(task.id, true);
    else if (task.parentId) selectRow(task.parentId);
  } else if (ev.key === 'Tab') {
    handled();
    if (ev.shiftKey) outdentTask(task); else indentTask(task);
  } else if (ev.altKey && (ev.key === 'ArrowUp' || ev.key === 'ArrowDown')) {
    handled();
    moveTaskBy(task, ev.key === 'ArrowUp' ? -1 : 1);
  } else if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
    handled();
    startQuickAdd(task.id, null);
  } else if (ev.key === 'Enter') {
    handled();
    openEdit(task.No);
  } else if (ev.key === 'Insert') {
    handled();
    const next = siblingsOf(task).find((t, i, arr) => arr[i - 1]?.id === task.id);
    startQuickAdd(task.parentId || '', next ? next.id : null);
  } else if (ev.key === 'Delete') {
    handled();
    deleteTask(task);
  }
}

/* ===================== ドラッグ＆ドロップで構造を変更 ===================== */
const DROP_CLASSES = ['drop-before', 'drop-after', 'drop-inside'];

function dropPosition(tr, event) {
  const rect = tr.getBoundingClientRect();
  const y = event.clientY - rect.top;
  if (y < rect.height * 0.28) return 'before';
  if (y > rect.height * 0.72) return 'after';
  return 'inside';
}

function canDrop(dragId, target) {
  if (!dragId || !target || dragId === target.id) return false;
  return !(target.ancestorIds || []).includes(dragId);
}

function clearDropMarkers() {
  document.querySelectorAll('#list-container tr.drop-before, #list-container tr.drop-after, #list-container tr.drop-inside')
    .forEach(tr => tr.classList.remove(...DROP_CLASSES));
}

function bindRowDragAndDrop(tr, task) {
  tr.addEventListener('dragstart', (ev) => {
    DRAG_ID = task.id;
    ev.dataTransfer.effectAllowed = 'move';
    ev.dataTransfer.setData('text/plain', task.id);
    tr.classList.add('is-dragging');
  });
  tr.addEventListener('dragend', () => {
    DRAG_ID = '';
    tr.classList.remove('is-dragging');
    clearDropMarkers();
  });
  tr.addEventListener('dragover', (ev) => {
    if (!canDrop(DRAG_ID, task)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'move';
    const pos = dropPosition(tr, ev);
    if (!tr.classList.contains(`drop-${pos}`)) {
      clearDropMarkers();
      tr.classList.add(`drop-${pos}`);
    }
  });
  tr.addEventListener('dragleave', (ev) => {
    if (!tr.contains(ev.relatedTarget)) tr.classList.remove(...DROP_CLASSES);
  });
  tr.addEventListener('drop', async (ev) => {
    ev.preventDefault();
    const dragId = DRAG_ID || ev.dataTransfer.getData('text/plain');
    clearDropMarkers();
    if (!canDrop(dragId, task)) return;
    const pos = dropPosition(tr, ev);
    if (pos === 'inside') {
      if (COLLAPSED.has(task.id)) { COLLAPSED.delete(task.id); saveCollapsed(); }
      await runTreeOperation('移動', () => api.move_task_node(dragId, task.id, null), { select: dragId });
      return;
    }
    let before = task.id;
    if (pos === 'after') {
      const siblings = siblingsOf(task).filter(t => t.id !== dragId);
      const idx = siblings.findIndex(t => t.id === task.id);
      before = siblings[idx + 1]?.id || null;
    }
    await runTreeOperation('移動', () => api.move_task_node(dragId, task.parentId || null, before), { select: dragId });
  });
}

/* ===================== コンテキストメニュー ===================== */
function ensureContextMenu() {
  let menu = document.getElementById(CONTEXT_MENU_ID);
  if (menu) return menu;
  menu = document.createElement('div');
  menu.id = CONTEXT_MENU_ID;
  menu.className = 'group-context-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-hidden', 'true');
  menu.style.display = 'none';
  document.body.appendChild(menu);
  return menu;
}

function hideContextMenu() {
  const menu = document.getElementById(CONTEXT_MENU_ID);
  if (!menu) return;
  menu.classList.remove('is-visible');
  menu.setAttribute('aria-hidden', 'true');
  menu.style.display = 'none';
}

function showContextMenu(event, task) {
  event.preventDefault();
  event.stopPropagation();
  const menu = ensureContextMenu();
  menu.innerHTML = '';
  const siblings = siblingsOf(task);
  const idx = siblings.findIndex(t => t.id === task.id);
  const items = [
    ['＋ サブタスクを追加（連続入力）', () => startQuickAdd(task.id, null)],
    ['＋ サブタスクを詳細入力で追加…', () => taskModal.openCreateChild(task.id)],
    ['＋ 直後に同じ階層のタスクを追加', () => startQuickAdd(task.parentId || '', siblings[idx + 1]?.id || null)],
    null,
    ['⇥ 一段下げる（直前のタスクの配下へ）', () => indentTask(task), idx <= 0],
    ['⇤ 一段上げる（親と同じ階層へ）', () => outdentTask(task), !task.parentId],
    ['↑ 上へ移動', () => moveTaskBy(task, -1), idx <= 0],
    ['↓ 下へ移動', () => moveTaskBy(task, 1), idx >= siblings.length - 1],
    null,
    ['このタスクの配下だけを表示', () => focusScope(task), !task.hasChildren],
    ['編集…', () => openEdit(task.No)],
    ['削除（配下のタスクも含む）', () => deleteTask(task)],
  ];
  items.forEach(item => {
    if (!item) {
      const sep = document.createElement('div');
      sep.className = 'group-context-menu-sep';
      menu.appendChild(sep);
      return;
    }
    const [label, handler, disabled] = item;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'group-context-menu-item';
    btn.textContent = label;
    btn.disabled = Boolean(disabled);
    btn.addEventListener('click', () => {
      hideContextMenu();
      handler();
    });
    menu.appendChild(btn);
  });
  menu.classList.add('is-visible');
  menu.setAttribute('aria-hidden', 'false');
  menu.style.left = '-9999px';
  menu.style.top = '-9999px';
  menu.style.display = 'block';
  const width = menu.offsetWidth || 0;
  const height = menu.offsetHeight || 0;
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const left = Math.min(event.clientX ?? 0, Math.max(0, vw - width - 8));
  const top = Math.min(event.clientY ?? 0, Math.max(0, vh - height - 8));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function focusScope(task) {
  const select = document.getElementById('flt-scope');
  if (!select) return;
  select.value = task.id;
  select.dispatchEvent(new Event('change'));
}

document.addEventListener('click', (event) => {
  const menu = document.getElementById(CONTEXT_MENU_ID);
  if (!menu || menu.contains(event.target)) return;
  hideContextMenu();
});
document.addEventListener('scroll', hideContextMenu, true);
window.addEventListener('blur', hideContextMenu);
window.addEventListener('resize', hideContextMenu);
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') hideContextMenu();
});

/* ===================== ツールバー (展開レベル) ===================== */
function setupTreeToolbar() {
  const bar = document.getElementById('wbs-toolbar');
  if (!bar || bar.dataset.bound === '1') return;
  bar.dataset.bound = '1';
  bar.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-wbs-action]');
    if (!btn) return;
    const action = btn.dataset.wbsAction;
    if (action === 'expand-all') expandAll();
    else if (action === 'collapse-all') expandToLevel(0);
    else if (action === 'level') expandToLevel(Number(btn.dataset.level) || 1);
    else if (action === 'add-root') startQuickAdd('', null);
    else if (action === 'clear-sort') { SORT_STATE = []; renderList(); }
  });
}

function updateToolbarState() {
  const stats = document.getElementById('wbs-toolbar-stats');
  if (stats) {
    const leaves = TASKS.filter(t => !t.hasChildren);
    const done = leaves.filter(t => TaskTree.isDone(t.ステータス)).length;
    const depth = TASKS.reduce((max, t) => Math.max(max, (t.level ?? 0) + 1), 0);
    stats.textContent = TASKS.length
      ? `全 ${TASKS.length} 件（末端 ${leaves.length} 件・完了 ${done} 件 / 階層 ${depth} 段）`
      : '';
  }
  const clearSort = document.querySelector('[data-wbs-action="clear-sort"]');
  if (clearSort) clearSort.hidden = SORT_STATE.length === 0;
}

setupTreeToolbar();

function buildAssigneeWorkload(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  workloadSummary?.update(list, {
    total: list.length,
    overall: Array.isArray(TASKS) ? TASKS.length : list.length,
  });
}

function handleSortToggle(columnKey) {
  const column = COLUMN_CONFIG_BY_KEY.get(columnKey);
  if (!column || !column.sortable) return;

  const idx = SORT_STATE.findIndex(entry => entry.key === columnKey);
  const cycle = columnKey === 'due' ? ['desc', 'asc'] : ['asc', 'desc'];

  if (idx === -1) {
    SORT_STATE.push({ key: columnKey, direction: cycle[0] });
  } else {
    const current = SORT_STATE[idx].direction;
    const position = cycle.indexOf(current);
    if (position >= 0 && position < cycle.length - 1) {
      SORT_STATE[idx].direction = cycle[position + 1];
    } else {
      SORT_STATE.splice(idx, 1);
    }
  }

  renderList();
}

function applySortHeaderState(thead) {
  if (!thead) return;
  const stateMap = new Map();
  SORT_STATE.forEach((entry, idx) => {
    stateMap.set(entry.key, { direction: entry.direction, order: idx + 1 });
  });

  thead.querySelectorAll('th[data-column-key]').forEach(th => {
    const key = th.dataset.columnKey;
    const info = stateMap.get(key);
    if (info) {
      th.dataset.sortDirection = info.direction;
      th.dataset.sortOrder = String(info.order);
      th.setAttribute('aria-sort', info.direction === 'asc' ? 'ascending' : 'descending');
    } else {
      th.removeAttribute('data-sort-direction');
      th.removeAttribute('data-sort-order');
      th.setAttribute('aria-sort', 'none');
    }
  });
}

/* ===================== Excel 同期 ===================== */
function handleSaveToExcel() {
  if (excelSyncHandlers?.handleSaveToExcel) {
    return excelSyncHandlers.handleSaveToExcel();
  }
  alert('保存機能が利用できません。');
}

async function handleReloadFromExcel() {
  if (!excelSyncHandlers?.handleReloadFromExcel) {
    alert('再読込機能が利用できません。');
    return;
  }
  await excelSyncHandlers.handleReloadFromExcel({
    onBeforeReload: () => resetInitialExcelLoadFlag?.(),
    onAfterReload: (payload) => applyStateFromPayload(payload, { preserveFilters: true, fallbackToApi: true }),
  });
}

function openValidationModal(options = {}) {
  if (!excelSyncHandlers?.openValidationModal) return;
  excelSyncHandlers.openValidationModal({
    columns: VALIDATION_COLUMNS,
    getCurrentValues: () => VALIDATIONS,
    onAfterRender: options.onAfterRender,
  });
}

function getFilteredTasks() {
  return filterController?.applyFilters(TASKS) ?? TASKS;
}

/* ===================== モーダル: 追加/編集 ===================== */
const taskModal = typeof createTaskModal === 'function'
  ? createTaskModal({
    apiAccessor: () => api,
    getDataRefs: () => ({
      statuses: STATUSES,
      validations: VALIDATIONS,
      priorityHelper,
      get tasks() { return TASKS; },
      set tasks(v) { TASKS = v; },
    }),
    onAfterSave: () => {
      refreshFilterData();
      renderList();
    },
  })
  : { openCreate: () => {}, openCreateChild: () => {}, openEdit: () => {}, closeModal: () => {} };

function openCreate(defaults) {
  const selected = SELECTED_ID ? findTask(SELECTED_ID) : null;
  // 選択中のタスクがあれば、その配下に追加するのを既定にする
  taskModal.openCreate({ parentId: selected ? selected.id : '', ...(defaults || {}) });
}

function openEdit(no) {
  taskModal.openEdit(no);
}

window.addEventListener('resize', scheduleHorizontalScrollbarUpdate);
