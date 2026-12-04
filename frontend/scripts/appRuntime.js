(function (global) {
  'use strict';

  const INITIAL_LOAD_FLAG_KEY = 'kanban:excelLoaded';

  const state = {
    api: null,
    runMode: 'mock',
    handlers: {
      save: null,
      reload: null,
    },
    keydownHandler: null,
  };

  function ready(fn) {
    if (typeof fn !== 'function') return;
    if (document.readyState !== 'loading') {
      try {
        fn();
      } catch (err) {
        console.error('[TaskAppRuntime] ready callback failed', err);
      }
      return;
    }
    document.addEventListener('DOMContentLoaded', () => {
      try {
        fn();
      } catch (err) {
        console.error('[TaskAppRuntime] ready callback failed', err);
      }
    }, { once: true });
  }

  function safeSessionGet(key) {
    try {
      return global.sessionStorage?.getItem(key) ?? null;
    } catch (err) {
      return null;
    }
  }

  function safeSessionSet(key, value) {
    try {
      global.sessionStorage?.setItem(key, value);
    } catch (err) {
      // ignore
    }
  }

  function safeSessionRemove(key) {
    try {
      global.sessionStorage?.removeItem(key);
    } catch (err) {
      // ignore
    }
  }

  function hasInitialExcelLoadFlag() {
    return safeSessionGet(INITIAL_LOAD_FLAG_KEY) === '1';
  }

  function markInitialExcelLoadFlag() {
    safeSessionSet(INITIAL_LOAD_FLAG_KEY, '1');
  }

  function resetInitialExcelLoadFlag() {
    safeSessionRemove(INITIAL_LOAD_FLAG_KEY);
  }

  /* ---------- 未保存インジケーター / 同期通知 ---------- */
  const MUTATING_METHODS = new Set(['add_task', 'update_task', 'move_task', 'delete_task', 'update_validations']);
  let dirtyFlag = false;

  function setDirty(value) {
    dirtyFlag = Boolean(value);
    const btn = document.getElementById('btn-save');
    if (btn) {
      btn.classList.toggle('has-unsaved', dirtyFlag);
      btn.title = dirtyFlag ? '未保存の変更があります（Ctrl+S で保存）' : 'Excel へ保存';
    }
  }

  function isDirty() {
    return dirtyFlag;
  }

  function notify(message, type = 'info', duration) {
    if (typeof global.showToast === 'function') {
      global.showToast(message, type, duration);
    } else {
      console.log('[kanban]', message);
    }
  }

  function formatConflicts(conflicts) {
    if (!Array.isArray(conflicts) || conflicts.length === 0) return '';
    const lines = conflicts.slice(0, 5).map(c => `・${c?.message || c?.task || '競合'}`);
    if (conflicts.length > 5) lines.push(`ほか ${conflicts.length - 5} 件`);
    return lines.join('\n');
  }

  const promptedConflictCopies = new Set();

  async function handleConflictCopies(payload) {
    const copies = Array.isArray(payload?.conflictCopies) ? payload.conflictCopies : [];
    const fresh = copies.filter(p => !promptedConflictCopies.has(p));
    if (fresh.length === 0 || !state.api) return;
    fresh.forEach(p => promptedConflictCopies.add(p));
    const names = fresh.map(p => String(p).split(/[\\/]/).pop()).join('\n');
    const ok = global.confirm(
      '同期ツールが作成した競合コピーが見つかりました。\n' + names +
      '\n\nこのファイルにだけ存在するタスクを取り込みますか？\n' +
      '（取り込み後は自動で保存し、競合コピーは「.merged_日時」付きの名前に変更して残します）'
    );
    try {
      if (!ok) {
        if (typeof state.api.ignore_conflict_copies === 'function') {
          await state.api.ignore_conflict_copies(fresh);
        }
        return;
      }
      if (typeof state.api.merge_conflict_copies !== 'function') return;
      const result = await state.api.merge_conflict_copies(fresh);
      const added = Number(result?.added) || 0;
      const detail = formatConflicts(result?.conflicts);
      notify(`競合コピーから ${added} 件のタスクを取り込みました。` + (detail ? '\n' + detail : ''), detail ? 'warning' : 'success', detail ? 10000 : 4000);
      receiveUpdate({ ...result, source: 'merge' });
    } catch (err) {
      notify('競合コピーの取り込みに失敗しました: ' + (err?.message || err), 'error', 8000);
    }
  }

  function handleSyncNotices(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (typeof payload.dirty === 'boolean') {
      setDirty(payload.dirty);
    }
    const conflictText = formatConflicts(payload.conflicts);
    if (payload.source === 'external') {
      if (conflictText) {
        notify('他のユーザーの変更を取り込みました（競合あり）\n' + conflictText, 'warning', 10000);
      } else {
        notify('Excel の変更を取り込みました', 'info');
      }
    } else if (conflictText && payload.source !== 'save' && payload.source !== 'merge') {
      notify('競合があります\n' + conflictText, 'warning', 10000);
    }
    if (Array.isArray(payload.conflictCopies) && payload.conflictCopies.length > 0) {
      setTimeout(() => { handleConflictCopies(payload); }, 0);
    }
  }

  let realtimeHandler = null;

  function receiveUpdate(payload) {
    let data = payload;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch (err) { data = {}; }
    }
    handleSyncNotices(data);
    if (typeof realtimeHandler === 'function') {
      realtimeHandler(data);
    }
  }

  function wrapApi(api) {
    if (!api || typeof Proxy !== 'function') return api;
    return new Proxy(api, {
      get(target, prop) {
        const value = target[prop];
        if (typeof value !== 'function') return value;
        return (...args) => {
          const result = value.apply(target, args);
          return Promise.resolve(result).then((res) => {
            if (MUTATING_METHODS.has(prop)) {
              setDirty(true);
            } else if ((prop === 'reload_from_excel' || prop === 'get_state_snapshot') && res && typeof res === 'object') {
              handleSyncNotices({ ...res, source: 'reload' });
            }
            return res;
          });
        };
      },
    });
  }

  function bindExcelActions({ onSave, onReload, enableKeyboardShortcuts = true } = {}) {
    state.handlers.save = typeof onSave === 'function' ? onSave : null;
    state.handlers.reload = typeof onReload === 'function' ? onReload : null;

    if (state.keydownHandler) {
      global.removeEventListener('keydown', state.keydownHandler);
      state.keydownHandler = null;
    }

    if (enableKeyboardShortcuts) {
      state.keydownHandler = (event) => {
        if (!event) return;
        const isModifier = event.ctrlKey || event.metaKey;
        if (!isModifier) return;
        const key = String(event.key || '').toLowerCase();
        if (key === 's' && state.handlers.save) {
          event.preventDefault();
          try {
            state.handlers.save(event);
          } catch (err) {
            console.error('[TaskAppRuntime] save handler failed', err);
          }
          return;
        }
        if (key === 'r' && event.shiftKey && state.handlers.reload) {
          event.preventDefault();
          try {
            state.handlers.reload(event);
          } catch (err) {
            console.error('[TaskAppRuntime] reload handler failed', err);
          }
        }
      };
      global.addEventListener('keydown', state.keydownHandler);
    }

    return () => {
      state.handlers.save = null;
      state.handlers.reload = null;
      if (state.keydownHandler) {
        global.removeEventListener('keydown', state.keydownHandler);
        state.keydownHandler = null;
      }
    };
  }

  function setupRuntime({ mockApiFactory, onApiChanged, onInit, onRealtimeUpdate } = {}) {
    const getMockApi = () => {
      if (typeof mockApiFactory === 'function') {
        try {
          return mockApiFactory();
        } catch (err) {
          console.error('[TaskAppRuntime] mockApiFactory failed', err);
        }
      }
      const common = global.TaskAppCommon || {};
      if (typeof common.createMockApi === 'function') {
        return common.createMockApi();
      }
      return null;
    };

    const assignApi = (rawApi, runMode) => {
      if (!rawApi) return;
      if (state.rawApi === rawApi) return; // ready と pywebviewready の二重初期化を防ぐ
      state.rawApi = rawApi;
      const api = wrapApi(rawApi);
      state.api = api;
      state.runMode = runMode;
      if (typeof onApiChanged === 'function') {
        try {
          onApiChanged({ api, runMode });
        } catch (err) {
          console.error('[TaskAppRuntime] onApiChanged callback failed', err);
        }
      }
      if (typeof onInit === 'function') {
        Promise.resolve(onInit({ api, runMode, force: true })).catch(err => {
          console.error('[TaskAppRuntime] initialization failed', err);
        });
      }
    };

    const handleRealtime = (payload) => {
      if (typeof onRealtimeUpdate !== 'function') return;
      Promise.resolve(onRealtimeUpdate(payload)).catch(err => {
        console.error('[TaskAppRuntime] failed to apply realtime payload', err);
      });
    };

    realtimeHandler = handleRealtime;
    global.__kanban_receive_update = (payload) => {
      resetInitialExcelLoadFlag();
      receiveUpdate(payload);
    };

    global.addEventListener('pywebviewready', () => {
      const pyApi = global.pywebview?.api;
      if (pyApi) {
        assignApi(pyApi, 'pywebview');
      }
    });

    const useMock = () => {
      if (state.rawApi) return;
      const mock = getMockApi();
      if (mock) {
        assignApi(mock, 'mock');
      }
    };

    ready(() => {
      const pyApi = global.pywebview?.api;
      if (pyApi && Object.keys(pyApi).length > 0) {
        assignApi(pyApi, 'pywebview');
      } else if (global.pywebview) {
        // pywebview 内では API の注入が DOMContentLoaded より遅れることがある。
        // ここでモックに切り替えるとサンプルデータが一瞬表示されるため、イベントを待つ。
        setTimeout(() => {
          const lateApi = global.pywebview?.api;
          if (lateApi && Object.keys(lateApi).length > 0) {
            assignApi(lateApi, 'pywebview');
          } else {
            useMock();
          }
        }, 5000);
      } else {
        useMock();
      }
    });

    return {
      get api() {
        return state.api;
      },
      get runMode() {
        return state.runMode;
      },
    };
  }

  global.TaskAppRuntime = {
    setupRuntime,
    hasInitialExcelLoadFlag,
    markInitialExcelLoadFlag,
    resetInitialExcelLoadFlag,
    bindExcelActions,
    setDirty,
    isDirty,
    notify,
    formatConflicts,
    receiveUpdate,
  };
}(window));
