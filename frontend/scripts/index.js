/* ===================== ランタイム切替（mock / pywebview） ===================== */
const {
  sanitizeTaskRecord,
  sanitizeTaskList,
  normalizeStatePayload,
  parseISO,
  getDueState,
  getPriorityLevel,
} = window.TaskAppCommon;

const {
  hasInitialExcelLoadFlag,
  resetInitialExcelLoadFlag,
} = window.TaskAppRuntime || {};

const {
  applyValidationState,
  createPriorityHelper,
  normalizeStatusLabel,
  denormalizeStatusLabel,
  PRIORITY_DEFAULT_OPTIONS,
  DEFAULT_STATUSES,
  UNSET_STATUS_LABEL,
} = window.TaskValidation || {};

const {
  constants: {
    ASSIGNEE_FILTER_ALL,
    ASSIGNEE_FILTER_UNASSIGNED,
    ASSIGNEE_UNASSIGNED_LABEL,
  },
} = window.TaskFilterUI;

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
const priorityHelper = createPriorityHelper({
  getValidations: () => VALIDATIONS,
  defaultOptions: PRIORITY_DEFAULT_OPTIONS,
});
const getPriorityOptions = () => priorityHelper.getOptions();
const getDefaultPriorityValue = () => priorityHelper.getDefaultValue();
const applyPriorityOptions = (selectEl, currentValue, preferDefault = false) => (
  priorityHelper.applyOptions(selectEl, currentValue, preferDefault)
);

const WORKLOAD_IN_PROGRESS_KEYWORDS = ['進行', '作業中', 'inprogress', 'wip'];
const WORKLOAD_HEAVY_THRESHOLD = 5;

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
    viewKey: 'kanban-board',
    headerOptions: {
      title: 'タスク・カンバン',
      currentView: 'kanban',
      hint: 'ドラッグ＆ドロップで列に移動できます',
      onAdd: () => openCreate(),
      onSave: () => handleSaveToExcel(),
      onValidations: () => openValidationModal(),
      onReload: () => handleReloadFromExcel(),
    },
    onRender: () => renderBoard(),
    onInit: () => init(true),
    onRealtimeUpdate: (payload) => applyStateFromPayload(payload, { preserveFilters: true, fallbackToApi: false }),
    onSave: () => handleSaveToExcel(),
    onReload: () => handleReloadFromExcel(),
    onApiChanged: ({ api: nextApi, runMode }) => {
      api = nextApi;
      RUN_MODE = runMode;
      console.log('[kanban] run mode:', RUN_MODE);
    },
    getStatuses: () => STATUSES,
    highlightPredicate: (entry) => workloadHighlightPredicate(entry),
    logLabel: 'kanban',
  })
  : {
    headerController: window.TaskAppHeader?.initHeader?.({
      title: 'タスク・カンバン',
      currentView: 'kanban',
      hint: 'ドラッグ＆ドロップで列に移動できます',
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

      filterController?.updateData({
        tasks: TASKS,
        statuses: STATUSES,
        validations: VALIDATIONS,
        preserveStatusSelection: true,
      });

      if (typeof closeModal === 'function') {
        closeModal();
      }

      renderBoard();
    },
  });
}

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

  filterController?.updateData({
    tasks: TASKS,
    statuses: STATUSES,
    validations: VALIDATIONS,
    preserveStatusSelection: preserveFilters,
  });
  renderBoard();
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

/* ===================== レンダリング ===================== */
function renderBoard() {
  const board = document.getElementById('board');
  if (!board) return;

  // 再描画 (外部更新の取り込み等) でスクロール位置が先頭に戻らないよう保存しておく
  const prevScrollLeft = board.scrollLeft;
  const prevColumnScroll = new Map();
  board.querySelectorAll('.column').forEach(col => {
    const body = col.querySelector('.column-body');
    if (body) prevColumnScroll.set(col.dataset.status, body.scrollTop);
  });

  board.innerHTML = '';

  const FILTERED = getFilteredTasks();
  const statusList = Array.isArray(STATUSES) ? STATUSES : [];

  // ステータス一覧に無いステータスのタスクが「どの列にも出ない」ことを防ぐ
  const knownStatuses = new Set(statusList);
  const orphanStatuses = [];
  FILTERED.forEach(t => {
    const label = normalizeStatusLabel(t.ステータス);
    if (!knownStatuses.has(label)) {
      knownStatuses.add(label);
      orphanStatuses.push(label);
    }
  });
  const columns = statusList.concat(orphanStatuses);

  if (columns.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'board-empty';
    empty.textContent = 'ステータスがありません。「入力規則」からステータスを追加してください。';
    board.appendChild(empty);
  }

  columns.forEach(status => {
    const columnTasks = FILTERED.filter(t => normalizeStatusLabel(t.ステータス) === status);
    if (status === UNSET_STATUS_LABEL && columnTasks.length === 0) {
      return;
    }

    const col = document.createElement('section');
    col.className = 'column';
    col.dataset.status = status;

    const header = document.createElement('div');
    header.className = 'column-header';
    const title = document.createElement('div');
    title.className = 'column-title';
    title.textContent = status;
    const count = document.createElement('div');
    count.className = 'column-count';
    // ↓ 絞り込み済みから件数を出す
    count.textContent = `${columnTasks.length} 件`;

    header.appendChild(title);
    header.appendChild(count);

    const body = document.createElement('div');
    body.className = 'column-body';
    const drop = document.createElement('div');
    drop.className = 'dropzone';
    drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('dragover'); });
    drop.addEventListener('dragleave', (e) => {
      if (!drop.contains(e.relatedTarget)) drop.classList.remove('dragover');
    });
    drop.addEventListener('drop', e => onDropCard(e, status, drop));

    // ↓ 絞り込み済みから、その列のカードを描画
    columnTasks
      .sort((a, b) => compareDueValues(a, b)
        || comparePriorityValues(a.優先度, b.優先度)
        || (a.No || 0) - (b.No || 0))
      .forEach(task => drop.appendChild(renderCard(task)));

    body.appendChild(drop);
    col.appendChild(header);
    col.appendChild(body);
    board.appendChild(col);
    if (prevColumnScroll.has(status)) {
      body.scrollTop = prevColumnScroll.get(status);
    }
  });

  board.scrollLeft = prevScrollLeft;

  if (headerController && typeof headerController.updateDueSummary === 'function') {
    headerController.updateDueSummary(FILTERED);
  } else {
    window.TaskAppHeader?.updateDueSummary(FILTERED);
  }
  buildAssigneeWorkload(FILTERED);
}


function buildAssigneeWorkload(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  workloadSummary?.update(list, {
    total: list.length,
    overall: Array.isArray(TASKS) ? TASKS.length : list.length,
  });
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

function compareDueValues(a, b) {
  const da = parseISO(a?.期限 || '');
  const db = parseISO(b?.期限 || '');
  if (da && db) {
    const diff = da.getTime() - db.getTime();
    if (diff !== 0) return diff;
    return 0;
  }
  if (da) return -1;
  if (db) return 1;
  return 0;
}

function renderCard(task) {
  const el = document.createElement('article');
  el.className = 'card';
  el.draggable = true;
  el.dataset.no = task.No;

  const dueState = getDueState(task);
  if (dueState?.level === 'overdue') {
    el.classList.add('due-overdue');
  } else if (dueState?.level === 'warning') {
    el.classList.add('due-warning');
  }

  el.addEventListener('dragstart', e => {
    e.dataTransfer.setData('text/plain', String(task.No));
    e.dataTransfer.effectAllowed = 'move';
    el.classList.add('is-dragging');
  });
  el.addEventListener('dragend', () => {
    el.classList.remove('is-dragging');
    document.querySelectorAll('.dropzone.dragover').forEach(z => z.classList.remove('dragover'));
  });

  el.addEventListener('dblclick', () => openEdit(task.No));
  if (task.hasChildren) el.classList.add('card-parent');

  // 上位タスクのパンくず (クリックでその WBS 範囲に絞り込み)
  if (Array.isArray(task.path) && task.path.length > 0) {
    const crumbs = document.createElement('div');
    crumbs.className = 'card-path';
    crumbs.title = TaskTree ? TaskTree.pathLabel(task) : task.path.join(' › ');
    task.path.forEach((label, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.className = 'card-path-sep';
        sep.textContent = '›';
        crumbs.appendChild(sep);
      }
      const crumb = document.createElement('span');
      crumb.className = 'card-path-item';
      crumb.textContent = label || '(無題)';
      crumbs.appendChild(crumb);
    });
    el.appendChild(crumbs);
  }

  const header = document.createElement('div');
  header.className = 'card-header';
  const title = document.createElement('div');
  title.className = 'card-title';
  title.textContent = task.タスク || '(無題)';
  const no = document.createElement('div');
  no.className = 'card-no';
  no.textContent = task.wbs ? task.wbs : `#${task.No}`;
  no.title = `WBS ${task.wbs || '-'} / No.${task.No}`;
  header.appendChild(title);
  header.appendChild(no);
  const meta = document.createElement('div');
  meta.className = 'card-meta';
  if (task.優先度 !== undefined && task.優先度 !== null && String(task.優先度).trim() !== '') {
    const bp = document.createElement('span');
    bp.className = 'badge badge-priority';
    bp.textContent = `優先度: ${task.優先度}`;
    const priorityLevel = getPriorityLevel(task.優先度);
    if (priorityLevel && priorityLevel !== 'unset' && priorityLevel !== 'custom') {
      bp.classList.add(`badge-priority-${priorityLevel}`);
    }
    meta.appendChild(bp);
  }
  if (task.担当者) {
    const b1 = document.createElement('span'); b1.className = 'badge badge-assignee'; b1.textContent = task.担当者; meta.appendChild(b1);
  }
  if (task.期限) {
    const b2 = document.createElement('span');
    b2.className = 'badge badge-date';
    let dueText = task.期限;
    if (dueState) {
      dueText += `（${dueState.label}）`;
      if (dueState.level === 'overdue') b2.classList.add('due-overdue');
      if (dueState.level === 'warning') b2.classList.add('due-warning');
    }
    b2.textContent = dueText;
    meta.appendChild(b2);
  }

  const notes = document.createElement('div');
  notes.className = 'card-notes';
  notes.textContent = task.備考 || '';

  el.appendChild(header);
  el.appendChild(meta);
  if (task.hasChildren) {
    el.appendChild(renderProgress(task));
  }
  el.appendChild(notes);

  const actions = document.createElement('div');
  actions.className = 'card-actions';
  const addChild = document.createElement('button');
  addChild.type = 'button';
  addChild.className = 'card-action';
  addChild.textContent = '＋ サブタスク';
  addChild.title = 'このタスクを分割してサブタスクを追加';
  addChild.addEventListener('click', (ev) => {
    ev.stopPropagation();
    taskModal.openCreateChild(task.id || task.No, { status: task.ステータス });
  });
  addChild.addEventListener('dblclick', ev => ev.stopPropagation());
  actions.appendChild(addChild);
  el.appendChild(actions);
  return el;
}

function renderProgress(task) {
  const p = task.progress || { done: 0, total: 0, ratio: 0 };
  const wrap = document.createElement('div');
  wrap.className = 'wbs-progress';
  wrap.title = `配下の末端タスク ${p.total} 件中 ${p.done} 件完了`;
  const bar = document.createElement('div');
  bar.className = 'wbs-progress-bar';
  const fill = document.createElement('div');
  fill.className = 'wbs-progress-fill';
  fill.style.width = `${Math.round((p.ratio || 0) * 100)}%`;
  bar.appendChild(fill);
  const label = document.createElement('span');
  label.className = 'wbs-progress-label';
  label.textContent = `サブタスク ${p.done}/${p.total}`;
  wrap.appendChild(bar);
  wrap.appendChild(label);
  return wrap;
}

/* ===================== DnD ===================== */
async function onDropCard(e, newStatus, dropzone) {
  e.preventDefault();
  dropzone.classList.remove('dragover');
  const no = parseInt(e.dataTransfer.getData('text/plain'), 10);
  if (!Number.isFinite(no) || no <= 0) return;
  const idx = TASKS.findIndex(t => t.No === no);
  if (idx < 0) return;
  const nextStatus = denormalizeStatusLabel(newStatus);
  if (normalizeStatusLabel(TASKS[idx].ステータス) === newStatus) return;

  try {
    const updated = await api.move_task(no, nextStatus);
    const current = TASKS.findIndex(t => t.No === no);
    if (current >= 0) {
      const sanitized = updated && typeof updated === 'object'
        ? sanitizeTaskRecord(updated, current)
        : null;
      TASKS[current] = sanitized || { ...TASKS[current], ステータス: nextStatus };
    }
    // 親タスクの進捗を再計算する
    TASKS = sanitizeTaskList(TASKS);
    filterController?.updateData({
      tasks: TASKS,
      statuses: STATUSES,
      validations: VALIDATIONS,
      preserveStatusSelection: true,
    });
    renderBoard();
  } catch (err) {
    alert('移動に失敗しました: ' + (err?.message || err));
  }
}

/* ドラッグ中にボード端へ近づいたら横スクロールする */
(function setupBoardHorizontalAutoScroll() {
  const board = document.getElementById('board');
  if (!board) return;
  const EDGE = 80;
  const MAX_STEP = 28;
  board.addEventListener('dragover', (e) => {
    const rect = board.getBoundingClientRect();
    const x = e.clientX;
    if (x < rect.left + EDGE) {
      const ratio = 1 - Math.max(0, x - rect.left) / EDGE;
      board.scrollLeft -= Math.ceil(MAX_STEP * ratio);
    } else if (x > rect.right - EDGE) {
      const ratio = 1 - Math.max(0, rect.right - x) / EDGE;
      board.scrollLeft += Math.ceil(MAX_STEP * ratio);
    }
  });
})();

/* ===================== ツールバー ===================== */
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

/* ===================== 入力規則モーダル ===================== */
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
      filterController?.updateData({
        tasks: TASKS,
        statuses: STATUSES,
        validations: VALIDATIONS,
        preserveStatusSelection: true,
      });
      renderBoard();
    },
  })
  : { openCreate: () => {}, openCreateChild: () => {}, openEdit: () => {}, closeModal: () => {} };

function openCreate(defaults) {
  taskModal.openCreate(defaults);
}

function openEdit(no) {
  taskModal.openEdit(no);
}
