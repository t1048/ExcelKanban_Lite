(function (global) {
  'use strict';

  const ROOT_VALUE = '';

  /**
   * タスク追加 / 編集モーダル (全画面共通)。
   *
   * getDataRefs() は { tasks, statuses, validations, priorityHelper } を返し、
   * tasks には setter を用意すること (構造が変わる操作の後に一覧を差し替えるため)。
   */
  function createTaskModal({ apiAccessor, getDataRefs, onAfterSave } = {}) {
    const resolveApi = () => {
      try { return apiAccessor(); } catch (_) { return {}; }
    };
    const common = () => global.TaskAppCommon || {};
    const tree = () => global.TaskTree;

    let CURRENT_EDIT = null;
    let CURRENT_MODE = 'create';
    let CREATE_CONTEXT = {};

    const findTask = (ref) => {
      const { tasks } = getDataRefs();
      const key = String(ref ?? '');
      return (tasks || []).find(t => String(t.No) === key || String(t.id) === key) || null;
    };

    function openCreate(defaults = {}) {
      CURRENT_EDIT = null;
      const { statuses, priorityHelper } = getDataRefs();
      const parent = defaults.parentId ? findTask(defaults.parentId) : null;
      CREATE_CONTEXT = { beforeId: defaults.beforeId || '' };
      openModal({
        No: '',
        id: '',
        parentId: parent ? parent.id : ROOT_VALUE,
        'ステータス': defaults.status ?? (statuses && statuses[0]) ?? '未着手',
        'タスク': '',
        '担当者': defaults.assignee ?? (parent ? parent['担当者'] || '' : ''),
        '優先度': priorityHelper ? priorityHelper.getDefaultValue() : '中',
        '期限': defaults.due ?? '',
        '備考': ''
      }, { mode: 'create' });
    }

    /** 指定タスクの子タスクを追加する */
    function openCreateChild(parentRef, defaults = {}) {
      const parent = findTask(parentRef);
      openCreate({ ...defaults, parentId: parent ? parent.id : '' });
    }

    function openEdit(no) {
      const t = findTask(no);
      if (!t) return;
      CURRENT_EDIT = t.No;
      openModal(t, { mode: 'edit' });
    }

    function closeModal() {
      const modal = document.getElementById('modal');
      if (!modal) return;
      modal.classList.remove('open');
      modal.setAttribute('aria-hidden', 'true');
    }

    async function reloadTasks(fallback) {
      const refs = getDataRefs();
      const { refetchTasks, sanitizeTaskList } = common();
      if (typeof refetchTasks === 'function') {
        refs.tasks = await refetchTasks(resolveApi(), fallback);
      } else if (typeof sanitizeTaskList === 'function') {
        refs.tasks = sanitizeTaskList(fallback);
      }
    }

    function fillParentOptions(select, task) {
      if (!select) return;
      const { tasks } = getDataRefs();
      const TT = tree();
      select.innerHTML = '';
      const root = document.createElement('option');
      root.value = ROOT_VALUE;
      root.textContent = '（最上位）';
      select.appendChild(root);
      const candidates = TT ? TT.parentCandidates(tasks, task.id || null) : (tasks || []);
      candidates.forEach(candidate => {
        const opt = document.createElement('option');
        opt.value = candidate.id ?? String(candidate.No);
        opt.textContent = TT ? TT.indentedLabel(candidate) : candidate['タスク'];
        select.appendChild(opt);
      });
      const current = String(task.parentId ?? ROOT_VALUE);
      select.value = Array.from(select.options).some(o => o.value === current) ? current : ROOT_VALUE;
    }

    function openModal(task, { mode }) {
      const modal = document.getElementById('modal');
      if (!modal) return;
      CURRENT_MODE = mode;
      const { tasks, statuses, priorityHelper } = getDataRefs();
      const denormalizeStatusLabel = global.TaskValidation?.denormalizeStatusLabel || (v => v);
      const normalizeStatusLabel = global.TaskValidation?.normalizeStatusLabel || (v => v);
      const UNSET_STATUS_LABEL = global.TaskValidation?.UNSET_STATUS_LABEL || 'ステータス未設定';
      const uniqAssignees = common().uniqAssignees;

      const title = document.getElementById('modal-title');
      const fno = document.getElementById('f-no');
      const fstat = document.getElementById('f-status');
      const fparent = document.getElementById('f-parent');
      const fttl = document.getElementById('f-title');
      const fwho = document.getElementById('f-assignee');
      const fprio = document.getElementById('f-priority');
      const fdue = document.getElementById('f-due');
      const fnote = document.getElementById('f-notes');
      const btnDelete = document.getElementById('btn-delete');
      const btnAddChild = document.getElementById('btn-add-child');
      const summary = document.getElementById('modal-wbs-summary');

      if (mode === 'create') {
        title.textContent = task.parentId ? 'サブタスク追加' : 'タスク追加';
      } else {
        title.textContent = task.wbs ? `タスク編集（WBS ${task.wbs}）` : 'タスク編集';
      }

      if (summary) {
        const parts = [];
        if (mode === 'edit') {
          const pathText = tree()?.pathLabel(task) || '';
          if (pathText) parts.push(`上位: ${pathText}`);
          if (task.hasChildren) {
            const p = task.progress || { done: 0, total: 0 };
            parts.push(`配下 ${p.total} 件中 ${p.done} 件完了`);
          }
        }
        summary.textContent = parts.join(' ／ ');
        summary.hidden = parts.length === 0;
      }

      const statusList = Array.isArray(statuses) ? statuses : [];
      const seen = new Set();
      fstat.innerHTML = '';
      statusList.forEach(status => {
        const normalized = normalizeStatusLabel(status);
        if (seen.has(normalized)) return;
        seen.add(normalized);
        const opt = document.createElement('option');
        opt.value = normalized;
        opt.textContent = normalized;
        fstat.appendChild(opt);
      });
      if (!seen.has(UNSET_STATUS_LABEL)) {
        const opt = document.createElement('option');
        opt.value = UNSET_STATUS_LABEL;
        opt.textContent = UNSET_STATUS_LABEL;
        fstat.appendChild(opt);
      }

      fno.value = task.No ?? '';
      fstat.value = normalizeStatusLabel(task['ステータス']);
      if (!Array.from(fstat.options).some(opt => opt.value === fstat.value)) {
        const opt = document.createElement('option');
        opt.value = fstat.value;
        opt.textContent = fstat.value;
        fstat.appendChild(opt);
      }
      fstat.value = normalizeStatusLabel(task['ステータス']);

      fillParentOptions(fparent, task);
      const originalParent = fparent ? fparent.value : ROOT_VALUE;

      fttl.value = task['タスク'] || '';
      fwho.value = task['担当者'] || '';

      if (fwho && typeof uniqAssignees === 'function') {
        setupAssigneeSuggestions(fwho, tasks, uniqAssignees);
      }

      if (fprio && priorityHelper) {
        priorityHelper.applyOptions(fprio, task['優先度'], mode === 'create');
      }

      fdue.value = (task['期限'] || '').slice(0, 10);
      fnote.value = task['備考'] || '';

      btnDelete.style.display = mode === 'edit' ? 'inline-flex' : 'none';
      if (btnAddChild) {
        btnAddChild.style.display = mode === 'edit' ? 'inline-flex' : 'none';
        btnAddChild.onclick = () => {
          const parentRef = task.id || task.No;
          closeModal();
          openCreateChild(parentRef);
        };
      }

      document.getElementById('btn-close').onclick = closeModal;
      document.getElementById('btn-cancel').onclick = closeModal;

      btnDelete.onclick = async () => {
        if (!CURRENT_EDIT) return;
        const target = findTask(CURRENT_EDIT);
        const descendants = target && tree() ? tree().build(getDataRefs().tasks).descendantsOf(target.id).length : 0;
        const label = target ? `「${target['タスク']}」` : 'このタスク';
        const message = descendants > 0
          ? `${label}と配下のタスク ${descendants} 件を削除しますか？`
          : `${label}を削除しますか？`;
        if (!confirm(message)) return;
        try {
          const api = resolveApi();
          const ok = await api.delete_task(CURRENT_EDIT);
          if (ok) {
            await reloadTasks((getDataRefs().tasks || []).filter(x => x.No !== CURRENT_EDIT));
            CURRENT_EDIT = null;
            closeModal();
            if (typeof onAfterSave === 'function') {
              onAfterSave();
            }
          } else {
            alert('削除できませんでした');
          }
        } catch (err) {
          alert('削除に失敗: ' + (err?.message || err));
        }
      };

      const form = document.getElementById('task-form');
      form.onsubmit = async (e) => {
        e.preventDefault();
        const payload = {
          'ステータス': denormalizeStatusLabel(fstat.value),
          'タスク': fttl.value.trim(),
          '担当者': fwho.value.trim(),
          '優先度': (fprio.value ?? '').trim(),
          '期限': fdue.value ? fdue.value : '',
          '備考': fnote.value
        };
        const parentValue = fparent ? fparent.value : ROOT_VALUE;
        if (mode === 'create') {
          payload.parentId = parentValue;
          if (CREATE_CONTEXT.beforeId) payload.beforeId = CREATE_CONTEXT.beforeId;
        } else if (parentValue !== originalParent) {
          payload.parentId = parentValue;
        }

        if (!payload['タスク']) {
          alert('タスクを入力してください。');
          fttl.focus();
          return;
        }

        try {
          const api = resolveApi();
          const current = getDataRefs().tasks || [];
          if (CURRENT_MODE === 'create') {
            const created = await api.add_task(payload);
            await reloadTasks(created ? current.concat([created]) : current);
          } else {
            const no = CURRENT_EDIT;
            const updated = await api.update_task(no, payload);
            await reloadTasks(current.map(x => (x.No === no && updated ? updated : x)));
          }
          CURRENT_EDIT = null;
          closeModal();
          if (typeof onAfterSave === 'function') {
            onAfterSave();
          }
        } catch (err) {
          alert('保存に失敗: ' + (err?.message || err));
        }
      };

      modal.classList.add('open');
      modal.setAttribute('aria-hidden', 'false');
      window.setTimeout(() => { if (mode === 'create') fttl.focus(); }, 0);
    }

    return {
      openCreate,
      openCreateChild,
      openEdit,
      closeModal,
      get currentEdit() { return CURRENT_EDIT; },
      set currentEdit(v) { CURRENT_EDIT = v; },
    };
  }

  function setupAssigneeSuggestions(fassignee, tasks, uniqAssignees) {
    const datalist = document.getElementById('modal-assignee-list');
    if (!fassignee || !datalist) return;

    const candidates = uniqAssignees(tasks);
    const seen = new Set();
    datalist.innerHTML = '';

    candidates.forEach(name => {
      const text = String(name ?? '').trim();
      if (!text || seen.has(text)) return;
      seen.add(text);
      const opt = document.createElement('option');
      opt.value = text;
      datalist.appendChild(opt);
    });

    const current = String(fassignee.value ?? '').trim();
    if (current && !seen.has(current)) {
      const opt = document.createElement('option');
      opt.value = current;
      datalist.appendChild(opt);
      seen.add(current);
    }

    fassignee.setAttribute('list', datalist.id);
  }

  global.TaskModalHelper = {
    createTaskModal,
    setupAssigneeSuggestions,
  };
}(window));
