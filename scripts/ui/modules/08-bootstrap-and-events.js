      /* =====================================================================
         Data Refresh, Live Auto-Sync Poll & Bootstrap
         ===================================================================== */
      function checkUiVersionUpdate(nextVersion) {
        const clean = String(nextVersion || '').trim();
        if (!clean) return;
        if (!state.uiVersion) {
          state.uiVersion = clean;
          return;
        }
        if (clean !== state.uiVersion) {
          state.uiUpdateAvailable = true;
          document.getElementById('uiHotReloadBar')?.classList.remove('hidden');
        }
      }

      async function triggerUiHotReload() {
        const btn = document.getElementById('btnHotReloadUiNow');
        if (btn) {
          btn.disabled = true;
          btn.textContent = '刷新中…';
        }
        try {
          const res = await callUiAction('get_ui_html', {}, 12000);
          if (!res?.html) {
            throw new Error('未获取到最新界面内容');
          }
          window.__TB_HOT_RESTORE__ = {
            selectedProject: state.selectedProject,
            view: state.view,
            layout: state.layout,
            settingsTab: state.settingsTab,
          };
          if (typeof window.__TB_DISPOSE_INSTANCE__ === 'function') {
            window.__TB_DISPOSE_INSTANCE__();
          }
          document.open();
          document.write(res.html);
          document.close();
        } catch (err) {
          if (btn) {
            btn.disabled = false;
            btn.textContent = '刷新界面';
          }
          showToast(err?.message || '自动刷新失败，请重新打开 Taskboard 面板');
        }
      }

      async function refreshSnapshot(preserveScroll = true) {
        try {
          const snap = await callUiAction('snapshot', {});
          if (snap.digest) state.lastDigest = snap.digest;
          checkUiVersionUpdate(snap.uiVersion);
          state.projects = snap.projects || [];
          if (snap.modelCatalog) state.modelCatalog = snap.modelCatalog;
          if (Array.isArray(snap.tagCatalog)) state.tagCatalog = snap.tagCatalog;
          if (snap.projectPreferences && typeof snap.projectPreferences === 'object') {
            state.projectPreferences = snap.projectPreferences;
          }
          state.tasks = snap.tasks || [];
          state.overviewTasks = snap.overviewTasks || null;
          state.features = snap.features || [];
          if (snap.triageSummary) state.triageSummary = snap.triageSummary;
          renderBoardOrSettings(preserveScroll);
          if (state.view === 'board' && state.layout === 'triage' && typeof loadTriageInbox === 'function') {
            loadTriageInbox({ silent: true, keepSelection: true });
          }
          updateLiveDotVisual(true);
        } catch (err) {
          showToast(err.message || '刷新失败');
        }
      }

      async function silentSyncSnapshot() {
        const prevMap = new Map(
          state.tasks.map((t) => [t.id, `${t.status}:${t.version}:${t.modelDisplay}:${(t.tags || []).join(',')}`])
        );
        const snap = await callUiAction('snapshot', {}, 8000);
        if (snap.digest) state.lastDigest = snap.digest;
        checkUiVersionUpdate(snap.uiVersion);
        state.projects = snap.projects || state.projects;
        if (snap.modelCatalog) state.modelCatalog = snap.modelCatalog;
        if (Array.isArray(snap.tagCatalog)) state.tagCatalog = snap.tagCatalog;
        if (snap.projectPreferences && typeof snap.projectPreferences === 'object') {
          state.projectPreferences = snap.projectPreferences;
        }

        const nextTasks = snap.tasks || [];
        const changedIds = [];
        for (const nt of nextTasks) {
          const sig = `${nt.status}:${nt.version}:${nt.modelDisplay}:${(nt.tags || []).join(',')}`;
          if (prevMap.get(nt.id) !== sig) {
            changedIds.push(nt.id);
          }
        }

        state.tasks = nextTasks;
        state.overviewTasks = snap.overviewTasks || null;
        state.features = snap.features || [];
        if (snap.triageSummary) state.triageSummary = snap.triageSummary;
        if (changedIds.length > 0) {
          for (const cid of changedIds) state.justSyncedIds.add(cid);
          setTimeout(() => {
            for (const cid of changedIds) state.justSyncedIds.delete(cid);
          }, 1800);
        }

        renderBoardOrSettings(true);
        updateLiveDotVisual(true);

        if (state.activeTask && !isEditingInsideDetailModal()) {
          const updatedSummary = nextTasks.find((x) => x.id === state.activeTask.id);
          if (
            updatedSummary &&
            (updatedSummary.version !== state.activeTask.version ||
              updatedSummary.status !== state.activeTask.status ||
              updatedSummary.modelDisplay !== state.activeTask.modelDisplay)
          ) {
            try {
              const det = await callUiAction('detail', { taskId: state.activeTask.id }, 8000);
              state.activeTask = det.task;
              state.artifactsLoadedForTaskId = '';
              renderDetailModal(true);
              if (state.detailTab === 'diff') {
                loadTaskDiff(state.activeTask.id);
                if (state.artifactGroupExpanded?.heatmap || state.artifactGroupExpanded?.device) {
                  loadTaskArtifacts(state.activeTask, true);
                }
              }
            } catch {}
          }
        }
      }

      async function pollDigestTick() {
        if (state.pollInFlight) return;
        if (state.dragTaskId || state.pointerPressed) return;
        if (document.activeElement?.id === 'quickAddTaskInput' || isEditingFormControl()) return;
        if (state.preferences?.autoRefreshBoard === false) return;
        if (document.visibilityState === 'hidden') return;
        if (!state.lastDigest) return;

        state.pollInFlight = true;
        try {
          const res = await callUiAction('poll_digest', {}, 5000);
          checkUiVersionUpdate(res?.uiVersion);
          if (state.pointerPressed || state.dragTaskId) return;
          if (res?.digest && res.digest !== state.lastDigest) {
            await silentSyncSnapshot();
          }
        } catch {
        } finally {
          state.pollInFlight = false;
        }
      }

      function startLiveSyncLoop() {
        let pointerResetTimer = null;
        let focusPollTimer = null;
        window.addEventListener(
          'pointerdown',
          () => {
            state.pointerPressed = true;
            clearTimeout(pointerResetTimer);
            pointerResetTimer = setTimeout(() => {
              state.pointerPressed = false;
            }, 1500);
          },
          { capture: true, signal: tbLifecycle.signal }
        );
        const clearPointer = () => {
          state.pointerPressed = false;
          clearTimeout(pointerResetTimer);
        };
        window.addEventListener('pointerup', clearPointer, { capture: true, signal: tbLifecycle.signal });
        window.addEventListener('pointercancel', clearPointer, { capture: true, signal: tbLifecycle.signal });

        tbTimers.add(setInterval(pollDigestTick, LIVE_POLL_INTERVAL_MS));
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') {
            clearTimeout(focusPollTimer);
            focusPollTimer = setTimeout(pollDigestTick, 350);
          }
        }, { signal: tbLifecycle.signal });
        window.addEventListener('focus', () => {
          // 延迟 350ms，避免首次点击面板获焦时后台重绘 DOM 吞掉 click 事件
          clearTimeout(focusPollTimer);
          focusPollTimer = setTimeout(pollDigestTick, 350);
        }, { signal: tbLifecycle.signal });
      }

      async function bootstrap() {
        const bootT0 = performance.now();
        const loaderEl = document.getElementById('bootLoader');
        const loaderText = document.getElementById('bootLoaderText');
        const retryBtn = document.getElementById('bootRetryBtn');
        if (loaderEl) loaderEl.classList.remove('hidden');
        if (loaderText) loaderText.textContent = '正在连接宿主…';
        if (retryBtn) {
          retryBtn.classList.add('hidden');
          retryBtn.onclick = () => bootstrap();
        }
        let initOk = false;
        const initT0 = performance.now();
        try {
          const initRes = await sendRpc(
            'ui/initialize',
            {
              protocolVersion: '2025-06-18',
              appInfo: { name: 'Taskboard', version: '0.29.1' },
              appCapabilities: {},
            },
            2500
          );
          initOk = true;
          try {
            window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*');
          } catch {}
          applyHostContext(initRes?.hostContext || initRes, initRes);
        } catch {}
        const initMs = Math.round(performance.now() - initT0);

        if (loaderText) loaderText.textContent = '正在加载看板数据…';
        const dataT0 = performance.now();
        try {
          const data = await callUiAction('bootstrap', {});
          const bootstrapMs = Math.round(performance.now() - dataT0);
          if (loaderText) loaderText.textContent = '正在渲染界面…';
          const renderT0 = performance.now();
          state.dataDir = data.dataDir || '';
          state.backupsDir = data.backupsDir || '';
          if (Array.isArray(data.savedBackups)) state.savedBackups = data.savedBackups;
          state.lastDigest = data.digest || '';
          state.uiVersion = String(data.uiVersion || '');
          state.projects = data.projects || [];
          if (data.modelCatalog) state.modelCatalog = data.modelCatalog;
          state.tasks = data.tasks || [];
          state.overviewTasks = data.overviewTasks || null;
          state.features = data.features || [];
          state.templates = data.templates || [];
          if (data.triageSummary) state.triageSummary = data.triageSummary;
          if (Array.isArray(data.tagCatalog)) state.tagCatalog = data.tagCatalog;
          state.preferences = { ...state.preferences, ...(data.preferences || {}) };
          if (data.projectPreferences && typeof data.projectPreferences === 'object') {
            state.projectPreferences = data.projectPreferences;
          }
          if (data.defaultDispatchPrompts && typeof data.defaultDispatchPrompts === 'object') {
            state.defaultDispatchPrompts = data.defaultDispatchPrompts;
          }
          if (Array.isArray(data.dispatchPromptPlaceholders)) {
            state.dispatchPromptPlaceholders = data.dispatchPromptPlaceholders;
          }
          if (data.updateStatus) state.updateStatus = data.updateStatus;
          if (data.runtimeHealth) state.runtimeHealth = data.runtimeHealth;
          if (data.projectConfigInfo) {
            state.projectConfigInfo = data.projectConfigInfo;
            state.projectConfigWorkspace = data.projectConfigInfo.workspacePath || '';
            initProjectConfigDraftFromInfo(state.projectConfigInfo);
          }
          state.layout = ['overview', 'kanban', 'list', 'triage'].includes(state.preferences.defaultLayout)
            ? state.preferences.defaultLayout
            : 'kanban';
          state.sortBy = state.preferences.sortBy || 'priority_updated';
          if (state.projects.length === 1) {
            state.selectedProject = state.projects[0].path;
          }
          if (window.__TB_HOT_RESTORE__ && typeof window.__TB_HOT_RESTORE__ === 'object') {
            const restored = window.__TB_HOT_RESTORE__;
            delete window.__TB_HOT_RESTORE__;
            if (restored.selectedProject) state.selectedProject = restored.selectedProject;
            if (restored.layout && ['overview', 'kanban', 'list', 'triage'].includes(restored.layout)) {
              state.layout = restored.layout;
            }
            if (restored.view === 'settings' || restored.view === 'board') {
              state.view = restored.view;
            }
            if (restored.settingsTab) state.settingsTab = restored.settingsTab;
          }
          syncEffectiveTheme();
          if (loaderEl) loaderEl.classList.add('hidden');
          renderBoardOrSettings(false);
          const renderMs = Math.round(performance.now() - renderT0);
          const totalMs = Math.round(performance.now() - bootT0);
          window.__TB_BOOT_TIMING__ = { initOk, initMs, bootstrapMs, renderMs, totalMs };
          const refreshEl = document.getElementById('refreshBtn');
          if (refreshEl) {
            refreshEl.title = `自动同步中（点击立即刷新）· 启动 ${totalMs}ms（握手 ${initMs}ms${initOk ? '' : ' 超时'} / 数据 ${bootstrapMs}ms / 渲染 ${renderMs}ms）`;
          }
          startLiveSyncLoop();
        } catch (err) {
          const msg = err.message || '初始化看板失败';
          if (loaderText) loaderText.textContent = `加载失败：${msg}`;
          if (retryBtn) retryBtn.classList.remove('hidden');
          showToast(msg);
        }
      }

      /* =====================================================================
         Keyboard Shortcuts & Kanban Drag-and-Drop
         ===================================================================== */
      window.addEventListener('keydown', async (e) => {
        if (featureDialog.open || inventoryDialog.open) return;
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
          if (state.view === 'board' && !activeAppDialog) {
            e.preventDefault();
            const targetInput =
              state.layout === 'triage'
                ? document.getElementById('triageSearchInput')
                : document.getElementById('searchInput');
            targetInput?.focus();
            targetInput?.select?.();
            return;
          }
        }
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
          if (state.activeTask && !document.getElementById('detailBackdrop').classList.contains('hidden')) {
            e.preventDefault();
            try {
              await saveActiveDetailEdits();
            } catch (err) {
              showToast(err.message);
            }
            return;
          }
        }

        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          const lb = document.getElementById('artifactLightboxBackdrop');
          if (lb && !lb.classList.contains('hidden') && !activeAppDialog) {
            e.preventDefault();
            stepArtifactLightbox(e.key === 'ArrowLeft' ? -1 : 1);
            return;
          }
        }

        if (e.key === 'Escape') {
          if (activeAppDialog) {
            closeAppDialog({ confirmed: false, action: 'cancel', value: '', options: {} });
            return;
          }
          const lb = document.getElementById('artifactLightboxBackdrop');
          if (lb && !lb.classList.contains('hidden')) {
            lb.classList.add('hidden');
            return;
          }
          const pinWs = document.getElementById('pinWsBackdrop');
          if (!pinWs.classList.contains('hidden')) {
            pinWs.classList.add('hidden');
            return;
          }
          if (state.filterPopoverOpen) {
            state.filterPopoverOpen = false;
            renderHeader();
            return;
          }
          const tplEd = document.getElementById('tplEditorBackdrop');
          if (!tplEd.classList.contains('hidden')) {
            tplEd.classList.add('hidden');
            state.tplDraft = null;
            return;
          }
          if (state.catalogOpen) {
            closeCatalogModal();
            return;
          }
          const createMod = document.getElementById('createBackdrop');
          if (!createMod.classList.contains('hidden')) {
            createMod.classList.add('hidden');
            state.composer = null;
            return;
          }
          const detailMod = document.getElementById('detailBackdrop');
          if (!detailMod.classList.contains('hidden')) {
            detailMod.classList.add('hidden');
            state.activeTask = null;
            state.detailDirty = false;
            return;
          }
          if (document.activeElement === document.getElementById('searchInput')) {
            document.getElementById('searchInput').blur();
          }
          return;
        }

        const tag = document.activeElement?.tagName;
        const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
        const anyModalOpen =
          !document.getElementById('createBackdrop').classList.contains('hidden') ||
          !document.getElementById('detailBackdrop').classList.contains('hidden') ||
          !document.getElementById('tplEditorBackdrop').classList.contains('hidden') ||
          !document.getElementById('pinWsBackdrop').classList.contains('hidden') || state.catalogOpen;

        if (!inInput && !anyModalOpen && !e.metaKey && !e.ctrlKey && !e.altKey) {
          if (e.key.toLowerCase() === 'n' && state.view === 'board') {
            e.preventDefault();
            openCreateModal();
          } else if (e.key === '/' && state.view === 'board') {
            e.preventDefault();
            document.getElementById('searchInput')?.focus();
          }
        }
      }, { signal: tbLifecycle.signal });

      const kanbanContainer = document.getElementById('kanbanView');
      kanbanContainer.addEventListener('dragstart', (e) => {
        const card = e.target.closest('.task-card[data-card-id]');
        if (!card || state.batchMode) {
          e.preventDefault();
          return;
        }
        state.dragTaskId = card.dataset.cardId;
        card.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', state.dragTaskId);
      });

      kanbanContainer.addEventListener('dragend', (e) => {
        const card = e.target.closest('.task-card');
        if (card) card.classList.remove('dragging');
        kanbanContainer.querySelectorAll('.column.drag-over').forEach((c) => c.classList.remove('drag-over'));
        state.dragTaskId = null;
      });

      kanbanContainer.addEventListener('dragover', (e) => {
        const col = e.target.closest('.column[data-drop-col]');
        if (!col || !state.dragTaskId) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        kanbanContainer.querySelectorAll('.column.drag-over').forEach((c) => {
          if (c !== col) c.classList.remove('drag-over');
        });
        col.classList.add('drag-over');
      });

      kanbanContainer.addEventListener('dragleave', (e) => {
        const col = e.target.closest('.column[data-drop-col]');
        if (col && !col.contains(e.relatedTarget)) {
          col.classList.remove('drag-over');
        }
      });

      kanbanContainer.addEventListener('drop', async (e) => {
        const col = e.target.closest('.column[data-drop-col]');
        kanbanContainer.querySelectorAll('.column.drag-over').forEach((c) => c.classList.remove('drag-over'));
        const taskId = state.dragTaskId || e.dataTransfer.getData('text/plain');
        state.dragTaskId = null;
        if (!col || !taskId) return;
        e.preventDefault();

        const toStatus = col.dataset.dropCol;
        const task = state.tasks.find((x) => x.id === taskId);
        if (!task || task.status === toStatus) return;

        if (toStatus === 'done' && task.hasWorktree) {
          openTaskModal(taskId, 'diff');
          showToast('该任务包含独立分支改动，请确认合并或直接标记完成');
          return;
        }

        try {
          await callUiAction('move_status', { taskId, toStatus });
          await refreshSnapshot(true);
          showToast(`${taskId} 已移至「${STATUS_LABELS[toStatus] || toStatus}」`);
        } catch (err) {
          showToast(err.message);
        }
      });

      /* =====================================================================
         Topbar & Board Click Events
         ===================================================================== */
      document.getElementById('projectSelect').addEventListener('change', (e) => {
        const val = e.target.value;
        if (val === '__ADD_CUSTOM__') {
          state.lastProjectOptionsSig = '';
          renderHeader();
          document.getElementById('pinWsInput').value = '';
          document.getElementById('pinWsBackdrop').classList.remove('hidden');
          return;
        }
        state.selectedProject = val;
        if (val && val !== '__ALL__') {
          state.projectConfigWorkspace = val;
          callUiAction('get_project_config', { workspacePath: val })
            .then((res) => {
              if (state.selectedProject !== val || state.projectConfigWorkspace !== val) return;
              state.projectConfigInfo = res.projectConfigInfo || null;
              initProjectConfigDraftFromInfo(state.projectConfigInfo);
              renderHeader();
              if (state.view === 'settings') renderSettingsPane();
            })
            .catch(() => {});
        }
        Object.assign(featureScope, { status: '', page: 0, query: '', stage: '' });
        featureScan = null;
        state.overviewPage = 0;
        state.overviewGroup = 'open';
        state.selectedIds.clear();
        state.triage.connectionFilter = '';
        state.triage.loaded = false;
        renderBoardOrSettings(false);
      });

      document.getElementById('searchInput').addEventListener('input', (e) => {
        state.searchQuery = e.target.value;
        renderBoardOrSettings(false);
      });

      document.getElementById('priorityFilterSelect').addEventListener('change', (e) => {
        state.priorityFilter = e.target.value;
        renderBoardOrSettings(false);
      });

      document.getElementById('moduleFilterSelect').addEventListener('change', (e) => {
        state.moduleFilter = e.target.value;
        renderBoardOrSettings(false);
      });

      document.getElementById('tagFilterSelect').addEventListener('change', (e) => {
        state.tagFilter = e.target.value;
        renderBoardOrSettings(false);
      });

      document.getElementById('sortSelect').addEventListener('change', (e) => {
        setBoardSortBy(e.target.value);
      });

      document.getElementById('humanFilterBtn').addEventListener('click', () => {
        state.humanOnly = !state.humanOnly;
        renderBoardOrSettings(false);
      });

      document.getElementById('batchModeBtn').addEventListener('click', () => {
        state.batchMode = !state.batchMode;
        if (!state.batchMode) state.selectedIds.clear();
        renderBoardOrSettings(true);
      });

      document.getElementById('layoutSegmented').addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-layout]');
        if (!btn) return;
        if (btn.dataset.layout === 'overview') featureScan = null;
        state.layout = btn.dataset.layout;
        renderBoardOrSettings(false);
      });

      document.getElementById('btnHotReloadUiNow')?.addEventListener('click', () => {
        triggerUiHotReload();
      });
      document.getElementById('refreshBtn').addEventListener('click', () => {
        featureScan = null;
        refreshSnapshot(true);
      });
      document.getElementById('openSettingsBtn').addEventListener('click', async () => {
        state.filterPopoverOpen = false;
        state.view = 'settings';
        renderBoardOrSettings(false);
        await Promise.all([ensureProjectConfigLoaded(false), refreshRuntimeHealth(true)]);
        if (state.view === 'settings' && !isEditingFormControl()) renderSettingsPane();
      });
      document.getElementById('topbarTriageSyncBtn')?.addEventListener('click', async () => {
        if (typeof runTriageSync === 'function') {
          await runTriageSync({ full: false });
        }
      });
      document.getElementById('topbarUpdateBtn')?.addEventListener('click', () => {
        state.filterPopoverOpen = false;
        state.view = 'settings';
        state.settingsTab = 'general';
        renderBoardOrSettings(false);
      });
      document.getElementById('backToBoardBtn').addEventListener('click', () => {
        state.view = 'board';
        renderBoardOrSettings(true);
      });
      document.getElementById('newTaskBtn').addEventListener('click', () => openCreateModal());

      document.getElementById('collapsedStrip').addEventListener('click', (e) => {
        const pill = e.target.closest('[data-col-toggle]');
        if (pill) toggleColumnCollapse(pill.dataset.colToggle);
      });

      document.getElementById('clearBatchBtn').addEventListener('click', () => {
        state.batchMode = false;
        state.selectedIds.clear();
        renderBoardOrSettings(true);
      });

      document.getElementById('batchBar').addEventListener('click', async (e) => {
        const btn = e.target.closest('button[data-batch]');
        if (!btn) return;
        const kind = btn.dataset.batch;
        const taskIds = [...state.selectedIds];
        if (!taskIds.length) return showToast('请先勾选要操作的任务卡片');
        if (
          kind === 'delete' &&
          !(await uiConfirm(`确认删除选中的 ${taskIds.length} 项任务吗？删除后无法恢复。`, {
            title: '批量删除任务',
            confirmText: '确认删除',
            danger: true,
          }))
        ) {
          return;
        }
        try {
          const payload =
            kind === 'urgent'
              ? { taskIds, operation: 'set_priority', priority: 'urgent' }
              : { taskIds, operation: kind };
          const prevLabel = btn.textContent;
          if (kind === 'complete_merge') {
            btn.disabled = true;
            btn.textContent = '批量合并中…';
          }
          const res = await callUiAction('batch_op', payload);
          btn.disabled = false;
          btn.textContent = prevLabel;
          state.selectedIds.clear();
          await refreshSnapshot(true);
          if (kind === 'complete_merge') {
            const failCnt = Array.isArray(res?.failed) ? res.failed.length : 0;
            showToast(
              failCnt > 0
                ? `已验收合并 ${res?.completedCount || 0} 项，${failCnt} 项遇冲突已保留待确认`
                : `已验收合并 ${res?.completedCount || 0} 项任务`
            );
          } else {
            showToast('批量操作已完成');
          }
        } catch (err) {
          btn.disabled = false;
          showToast(err.message);
        }
      });

      document.querySelector('.workspace-body').addEventListener('click', async (e) => {
        const ovWb = e.target.closest('[data-ov-triage-writeback]');
        if (ovWb) {
          e.stopPropagation();
          const itemId = ovWb.dataset.ovTriageWriteback;
          if (itemId && typeof window.openTriageWritebackFromOverview === 'function') {
            await window.openTriageWritebackFromOverview(itemId);
          }
          return;
        }
        const ovTriage = e.target.closest('[data-ov-open-triage]');
        if (ovTriage) {
          e.stopPropagation();
          const targetStage = ovTriage.dataset.ovOpenTriage || 'inbox';
          const targetItemId = ovTriage.dataset.triageItemId || '';
          state.layout = 'triage';
          state.triage.stage = targetStage;
          if (targetItemId) {
            state.triage.selectedItemId = targetItemId;
            state.triage.narrowDetailOpen = true;
          }
          state.triage.loaded = true;
          renderBoardOrSettings(false);
          if (typeof loadTriageInbox === 'function') {
            await loadTriageInbox({ silent: false, keepSelection: Boolean(targetItemId) });
          }
          return;
        }
        const ovSec = e.target.closest('[data-ov-sec]');
        if (ovSec) {
          state.overviewSection = ovSec.dataset.ovSec || 'plan';
          renderOverviewView(getFilteredTasks());
          return;
        }
        const group = e.target.closest('[data-ov-group]');
        const page = e.target.closest('[data-ov-page]');
        if (group || page) {
          const fromKpi = Boolean(group && group.classList.contains('ov-kpi-card'));
          const prevSec = state.overviewSection;
          if (group) {
            state.overviewGroup = group.dataset.ovGroup;
            if (state.overviewSection !== 'queue' && state.overviewSection !== 'all') {
              state.overviewSection = 'queue';
            }
          }
          state.overviewPage = page ? Number(page.dataset.ovPage) : 0;
          const keepScroll = !fromKpi && prevSec === state.overviewSection ? captureOverviewScrollState() : null;
          renderOverviewView(getFilteredTasks());
          if (keepScroll) restoreOverviewScrollState(keepScroll);
          if (fromKpi) {
            document.getElementById('overviewTaskQueue')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }
          return;
        }
        const create = e.target.closest('[data-ov-create]');
        if (create) {
          openCreateModal('', '', create.dataset.ovCreate);
          return;
        }
        const ovClear = e.target.closest('[data-ov-clear-filters]');
        if (ovClear) {
          state.moduleFilter = '';
          state.tagFilter = '';
          state.priorityFilter = '';
          state.searchQuery = '';
          state.humanOnly = false;
          const sInp = document.getElementById('searchInput');
          if (sInp) sInp.value = '';
          renderBoardOrSettings(false);
          return;
        }

        const ovCompleteMod = e.target.closest('[data-ov-complete-module]');
        if (ovCompleteMod) {
          e.stopPropagation();
          const modVal = ovCompleteMod.dataset.ovCompleteModule || '';
          const modLabel = ovCompleteMod.dataset.ovModuleLabel || modVal;
          const taskIds = JSON.parse(ovCompleteMod.dataset.ovReviewIds || '[]');
          const reviewCount = taskIds.length;
          const uiCount = Number(ovCompleteMod.dataset.ovUiCount || 0);
          const checkboxes = [];
          if (uiCount > 0) {
            checkboxes.push({
              key: 'excludeUi',
              label: `跳过带 UI 标签的 ${uiCount} 张任务（保留在「待确认」待看图）`,
              checked: false,
            });
          }
          const dlg = await openAppDialog({
            mode: 'confirm',
            title: `一键验收模块：${modLabel}`,
            message: `将批量验收模块「${modLabel}」当前筛选下的 ${reviewCount} 张待确认任务，按线性方式依次合并并清理独立分支（若某张卡遇冲突会自动跳过并保留在待确认列）。`,
            checkboxes,
            confirmText: `合并并完成 (${reviewCount})`,
            altText: '仅标记完成（不合并分支）',
            cancelText: '取消',
          });
          if (!dlg.confirmed) return;

          const prevLabel = ovCompleteMod.textContent;
          ovCompleteMod.disabled = true;
          ovCompleteMod.textContent = '批量验收中…';
          try {
            const res = await callUiAction('complete_module_review', {
              workspacePath: state.selectedProject,
              module: modVal,
              taskIds,
              mergeWorktree: dlg.action !== 'alt',
              excludeUi: Boolean(dlg.options?.excludeUi),
              forceIncompleteChecklist: false,
            });
            await refreshSnapshot(true);
            const failCnt = Array.isArray(res?.failed) ? res.failed.length : 0;
            const skipUiText = res?.skippedUiCount > 0 ? `，已保留 ${res.skippedUiCount} 张 UI 卡` : '';
            if (failCnt > 0) {
              const firstErr = res.failed[0];
              showToast(`模块 ${modLabel} 已完成 ${res.completedCount} 张${skipUiText}，${failCnt} 张遇阻（如 ${firstErr.taskId}）`);
            } else {
              showToast(`模块 ${modLabel} 已批量验收完成 ${res.completedCount} 张任务${skipUiText}`);
            }
          } catch (err) {
            ovCompleteMod.disabled = false;
            ovCompleteMod.textContent = prevLabel;
            showToast(err.message);
          }
          return;
        }

        const ovDrill = e.target.closest('[data-ov-drill-module]');
        if (ovDrill) {
          e.stopPropagation();
          state.moduleFilter = ovDrill.dataset.ovDrillModule || '';
          state.layout = ovDrill.dataset.ovTarget || 'kanban';
          renderBoardOrSettings(false);
          return;
        }

        const ovTag = e.target.closest('[data-ov-filter-tag]');
        if (ovTag) {
          state.tagFilter = ovTag.dataset.ovFilterTag || '';
          state.layout = 'list';
          renderBoardOrSettings(false);
          return;
        }

        const ovHuman = e.target.closest('[data-ov-jump-human]');
        if (ovHuman) {
          state.humanOnly = true;
          state.layout = 'kanban';
          renderBoardOrSettings(false);
          return;
        }

        const ovJump = e.target.closest('[data-ov-jump-layout]');
        if (ovJump) {
          state.layout = ovJump.dataset.ovJumpLayout || 'kanban';
          if (ovJump.dataset.ovSort) {
            setBoardSortBy(ovJump.dataset.ovSort);
          } else {
            renderBoardOrSettings(false);
          }
          return;
        }

        const sortTh = e.target.closest('th[data-sort-col]');
        if (sortTh) {
          const col = sortTh.dataset.sortCol;
          let nextSort = state.sortBy;
          if (col === 'status') {
            nextSort = state.sortBy === 'status_asc' ? 'priority_updated' : 'status_asc';
          } else if (col === 'id') {
            nextSort = state.sortBy === 'id_asc' ? 'id_desc' : 'id_asc';
          } else if (col === 'created') {
            nextSort = state.sortBy === 'created_desc' ? 'created_asc' : 'created_desc';
          } else if (col === 'updated') {
            nextSort = state.sortBy === 'updated_desc' ? 'updated_asc' : 'updated_desc';
          }
          setBoardSortBy(nextSort);
          return;
        }

        const colCollapse = e.target.closest('[data-col-toggle]');
        if (colCollapse) {
          e.stopPropagation();
          toggleColumnCollapse(colCollapse.dataset.colToggle);
          return;
        }

        const chk = e.target.closest('input[data-select-id]');
        if (chk) {
          e.stopPropagation();
          const id = chk.dataset.selectId;
          if (chk.checked) state.selectedIds.add(id);
          else state.selectedIds.delete(id);
          renderHeader();
          return;
        }

        const quickDispatch = e.target.closest('[data-quick-dispatch]');
        if (quickDispatch) {
          e.stopPropagation();
          const taskId = quickDispatch.dataset.quickDispatch;
          const task = state.tasks.find((x) => x.id === taskId);
          try {
            const dRes = await dispatchTaskWithRouting({
              taskId,
              workspacePath: task?.workspacePath || '',
              targetSelection: task?.targetConversationId || '',
            });
            if (dRes.launched) {
              showToast(dRes.toast || `已发起执行：${taskId}`);
              await refreshSnapshot(true);
            }
          } catch (err) {
            showToast(err.message);
          }
          return;
        }

        const quickComplete = e.target.closest('[data-quick-complete]');
        if (quickComplete) {
          e.stopPropagation();
          const taskId = quickComplete.dataset.quickComplete;
          const hasWt = quickComplete.dataset.hasWt === '1';
          const prevLabel = quickComplete.textContent;
          quickComplete.disabled = true;
          quickComplete.textContent = hasWt ? '合并中…' : '处理中…';
          const runComplete = async (forceIncompleteChecklist = false) => {
            await callUiAction('complete_task', {
              taskId,
              mergeWorktree: true,
              cleanupWorktree: true,
              appendLessonToAgents: false,
              lessonText: '',
              forceIncompleteChecklist,
            });
            await refreshSnapshot(true);
            showToast(hasWt ? `${taskId} 代码已合并，任务完成` : `${taskId} 已确认完成`);
          };
          try {
            await runComplete(false);
          } catch (err) {
            if (String(err.message).includes('CHECKLIST_INCOMPLETE_CONFIRM_REQUIRED')) {
              if (
                await uiConfirm(`${err.message}\n是否仍要直接完成？`, {
                  title: '验收清单尚未全部勾选',
                  confirmText: '仍要直接完成',
                })
              ) {
                try {
                  await runComplete(true);
                } catch (err2) {
                  quickComplete.disabled = false;
                  quickComplete.textContent = prevLabel;
                  showToast(err2.message);
                }
              } else {
                quickComplete.disabled = false;
                quickComplete.textContent = prevLabel;
              }
            } else {
              quickComplete.disabled = false;
              quickComplete.textContent = prevLabel;
              showToast(err.message);
            }
          }
          return;
        }

        const quickRevert = e.target.closest('[data-quick-revert]');
        if (quickRevert) {
          e.stopPropagation();
          const taskId = quickRevert.dataset.quickRevert;
          try {
            await callUiAction('move_status', { taskId, toStatus: 'review', revertFromDone: true });
            await refreshSnapshot(true);
            showToast(`已撤回验收，${taskId} 退回「待确认」`);
          } catch (err) {
            showToast(err.message);
          }
          return;
        }

        const quickExpand = e.target.closest('[data-quick-add-expand]');
        if (quickExpand) {
          e.stopPropagation();
          const draft = document.getElementById('quickAddTaskInput')?.value || state.quickAddDraft || '';
          state.quickAddDraft = '';
          const inp = document.getElementById('quickAddTaskInput');
          if (inp) inp.value = '';
          openCreateModal('', draft);
          return;
        }

        const openTabBtn = e.target.closest('[data-open-task]');
        if (openTabBtn) {
          e.stopPropagation();
          openTaskModal(openTabBtn.dataset.openTask, openTabBtn.dataset.openTab || 'overview');
          return;
        }

        const card = e.target.closest('[data-card-id]');
        if (card && state.view === 'board') {
          if (state.batchMode) {
            const id = card.dataset.cardId;
            if (state.selectedIds.has(id)) state.selectedIds.delete(id);
            else state.selectedIds.add(id);
            renderBoardOrSettings(true);
          } else {
            const clickedTask = state.tasks.find((x) => x.id === card.dataset.cardId);
            const smartTab =
              clickedTask?.status === 'review'
                ? isTaskAwaitingPlan(clickedTask)
                  ? 'plan'
                  : 'diff'
                : 'overview';
            openTaskModal(card.dataset.cardId, smartTab);
          }
        }
      });

      document.querySelector('.workspace-body').addEventListener('input', (e) => {
        if (e.target.id === 'quickAddTaskInput') {
          state.quickAddDraft = e.target.value;
        }
      });

      document.querySelector('.workspace-body').addEventListener('keydown', async (e) => {
        if (e.target.id === 'quickAddTaskInput') {
          if (e.key === 'Enter') {
            e.preventDefault();
            await submitQuickAddTask(Boolean(e.metaKey || e.ctrlKey));
          } else if (e.key === 'Escape') {
            e.target.blur();
          }
        }
      });

      /* Composer Modal Events */
      document.getElementById('createBackdrop').addEventListener('click', async (e) => {
        if (
          e.target.id === 'createBackdrop' ||
          e.target.closest('#closeCreateBtn') ||
          e.target.id === 'cancelCreateBtn'
        ) {
          document.getElementById('createBackdrop').classList.add('hidden');
          state.composer = null;
          return;
        }

        const c = state.composer;
        if (!c) return;

        const advToggle = e.target.closest('[data-toggle-composer-adv]');
        if (advToggle) {
          syncComposerDomInputs();
          c.showAdvanced = !c.showAdvanced;
          renderCreateModal();
          return;
        }

        const tplPill = e.target.closest('[data-pick-tpl]');
        if (tplPill) {
          syncComposerDomInputs();
          applyTemplateToComposer(tplPill.dataset.pickTpl);
          renderCreateModal();
          return;
        }

        const edTab = e.target.closest('[data-ed-mode]');
        if (edTab) {
          syncComposerDomInputs();
          c.editorMode = edTab.dataset.edMode;
          renderCreateModal();
          if (c.editorMode !== 'preview') {
            document.getElementById('composerMainTextarea')?.focus();
          }
          return;
        }

        const trackBtn = e.target.closest('[data-pick-track]');
        if (trackBtn) {
          syncComposerDomInputs();
          c.track = trackBtn.dataset.pickTrack;
          renderCreateModal();
          return;
        }

        const prioBtn = e.target.closest('[data-pick-prio]');
        if (prioBtn) {
          syncComposerDomInputs();
          c.priority = prioBtn.dataset.pickPrio;
          renderCreateModal();
          return;
        }

        const presetChkBtn = e.target.closest('[data-preset-chk]');
        if (presetChkBtn) {
          syncComposerDomInputs();
          const text = String(presetChkBtn.dataset.presetChk || '').trim();
          if (text) {
            const existIdx = c.checklist.findIndex((item) => String(item).trim().toLowerCase() === text.toLowerCase());
            if (existIdx >= 0) {
              c.checklist.splice(existIdx, 1);
            } else {
              c.checklist.push(text);
            }
            renderCreateModal();
          }
          return;
        }

        if (e.target.id === 'composerClearChkBtn') {
          syncComposerDomInputs();
          c.checklist = [];
          renderCreateModal();
          document.getElementById('composerNewChkInput')?.focus();
          return;
        }

        const composerTagBtn = e.target.closest('[data-tag-toggle-scope="composer"]');
        if (composerTagBtn) {
          syncComposerDomInputs();
          c.tags = toggleTagInList(c.tags, composerTagBtn.dataset.tagName);
          renderCreateModal();
          return;
        }

        if (e.target.id === 'composerAddTagBtn') {
          syncComposerDomInputs();
          const inp = document.getElementById('composerCustomTagInput');
          const val = inp?.value.trim();
          if (val) {
            c.tags = addTagToList(c.tags, val);
            renderCreateModal();
            document.getElementById('composerCustomTagInput')?.focus();
          }
          return;
        }

        const rmDep = e.target.closest('[data-composer-rm-dep]');
        if (rmDep) {
          syncComposerDomInputs();
          c.blockedBy = c.blockedBy.filter((x) => x !== rmDep.dataset.composerRmDep);
          renderCreateModal();
          return;
        }

        const rmChk = e.target.closest('[data-rm-chk]');
        if (rmChk) {
          syncComposerDomInputs();
          c.checklist.splice(Number(rmChk.dataset.rmChk), 1);
          renderCreateModal();
          return;
        }

        if (e.target.id === 'composerAddChkBtn') {
          syncComposerDomInputs();
          const inp = document.getElementById('composerNewChkInput');
          const val = inp?.value.trim();
          if (val) {
            appendChecklistLinesToComposer(val);
            renderCreateModal();
            document.getElementById('composerNewChkInput')?.focus();
          } else {
            inp?.focus();
          }
          return;
        }

        if (e.target.id === 'composerInitSpecBtn') {
          syncComposerDomInputs();
          try {
            const res = await callUiAction('init_agents_md', { workspacePath: c.workspacePath });
            state.projects = res.projects || state.projects;
            c.specPath = 'AGENTS.md';
            renderCreateModal();
            showToast('已在项目根目录生成 AGENTS.md');
          } catch (err) {
            showToast(err.message);
          }
          return;
        }

        if (e.target.closest('#submitCreateAndRunBtn')) {
          await submitComposerTask(true);
          return;
        }

        if (e.target.closest('#submitCreateBtn')) {
          await submitComposerTask(false);
        }
      });

      document.getElementById('createBackdrop').addEventListener('input', (e) => {
        const c = state.composer;
        if (!c) return;
        if (e.target.matches('.composer-chk-item-input[data-edit-chk-idx]')) {
          const idx = Number(e.target.dataset.editChkIdx);
          if (Number.isInteger(idx) && idx >= 0 && idx < c.checklist.length) {
            c.checklist[idx] = e.target.value;
          }
        }
      });

      document.getElementById('createBackdrop').addEventListener('paste', (e) => {
        const c = state.composer;
        if (!c || e.target.id !== 'composerNewChkInput') return;
        const pasted = e.clipboardData?.getData('text') || '';
        if (pasted.includes('\n')) {
          e.preventDefault();
          syncComposerDomInputs();
          const currentVal = e.target.value.trim();
          appendChecklistLinesToComposer(currentVal ? `${currentVal}\n${pasted}` : pasted);
          renderCreateModal();
          document.getElementById('composerNewChkInput')?.focus();
        }
      });

      document.getElementById('createBackdrop').addEventListener('change', async (e) => {
        const c = state.composer;
        if (!c) return;
        syncComposerDomInputs();
        if (e.target.id === 'composerWsSelect') {
          c.workspacePath = e.target.value;
          const p = state.projects.find((x) => x.path === c.workspacePath);
          c.specPath = p?.defaultSpecPath || '';
          c.targetConversationId = '';
          c.blockedBy = [];
          renderCreateModal();
        } else if (e.target.id === 'composerModelSelect') {
          c.modelSelect = e.target.value;
          c.reasoningEffort = clampEffortForModel(c.modelSelect, c.reasoningEffort);
          const effSel = document.getElementById('composerEffortSelect');
          if (effSel) {
            effSel.innerHTML = buildEffortSelectOptionsHtml(c.modelSelect, c.reasoningEffort);
            effSel.disabled = getEffortsForModel(c.modelSelect).length <= 1;
          }
        } else if (e.target.id === 'composerEffortSelect') {
          c.reasoningEffort = e.target.value;
        } else if (e.target.id === 'composerSpecSelect') {
          c.specPath = e.target.value;
        } else if (e.target.id === 'composerIsoSelect') {
          c.isolationMode = e.target.value;
        } else if (e.target.id === 'composerConvSelect') {
          c.targetConversationId = e.target.value;
        } else if (e.target.id === 'composerCronSelect') {
          if (e.target.value === '__CUSTOM_CRON__') {
            const expr = await uiPrompt(
              '请输入 5 段式 Cron 定时表达式（分 时 日 月 周，例如 30 9 * * 1-5）：',
              c.cronExpr || '0 9 * * *',
              { title: '自定义定时表达式', placeholder: '0 9 * * *' }
            );
            c.cronExpr = expr ? expr.trim() : c.cronExpr;
            renderCreateModal();
          } else {
            c.cronExpr = e.target.value;
          }
        } else if (e.target.id === 'composerAddDepSelect' && e.target.value) {
          if (!c.blockedBy.includes(e.target.value)) {
            c.blockedBy.push(e.target.value);
          }
          renderCreateModal();
        }
      });

      document.getElementById('createBackdrop').addEventListener('keydown', async (e) => {
        if (!state.composer) return;
        if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && e.target.id === 'composerCustomTagInput') {
          e.preventDefault();
          syncComposerDomInputs();
          const val = e.target.value.trim();
          if (val) {
            state.composer.tags = addTagToList(state.composer.tags, val);
            renderCreateModal();
            document.getElementById('composerCustomTagInput')?.focus();
          }
          return;
        }
        if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && e.target.id === 'composerNewChkInput') {
          e.preventDefault();
          syncComposerDomInputs();
          const val = e.target.value.trim();
          if (val) {
            appendChecklistLinesToComposer(val);
            renderCreateModal();
            document.getElementById('composerNewChkInput')?.focus();
          }
          return;
        }
        if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && e.target.matches('.composer-chk-item-input')) {
          e.preventDefault();
          document.getElementById('composerNewChkInput')?.focus();
          return;
        }
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          await submitComposerTask(Boolean(e.shiftKey));
        }
      });

      /* Template Editor Modal Events */
      document.getElementById('tplEditorBackdrop').addEventListener('change', (e) => {
        if (e.target.id === 'tplEditModel' && state.tplDraft) {
          syncTplDraftInputs();
          state.tplDraft.reasoningEffort = clampEffortForModel(
            state.tplDraft.modelSelect,
            state.tplDraft.reasoningEffort
          );
          const effEl = document.getElementById('tplEditEffort');
          if (effEl) {
            effEl.innerHTML = buildEffortSelectOptionsHtml(
              state.tplDraft.modelSelect,
              state.tplDraft.reasoningEffort
            );
            effEl.disabled = getEffortsForModel(state.tplDraft.modelSelect).length <= 1;
          }
        }
      });

      document.getElementById('tplEditorBackdrop').addEventListener('click', async (e) => {
        if (
          e.target.id === 'tplEditorBackdrop' ||
          e.target.closest('#closeTplEditorBtn') ||
          e.target.id === 'cancelTplEditorBtn'
        ) {
          document.getElementById('tplEditorBackdrop').classList.add('hidden');
          state.tplDraft = null;
          return;
        }
        const d = state.tplDraft;
        if (!d) return;

        const rmBtn = e.target.closest('[data-tpl-rm-chk]');
        if (rmBtn) {
          syncTplDraftInputs();
          d.checklist.splice(Number(rmBtn.dataset.tplRmChk), 1);
          renderTemplateEditorModal();
          return;
        }
        if (e.target.id === 'tplAddChkBtn') {
          syncTplDraftInputs();
          const inp = document.getElementById('tplNewChkInput');
          const val = inp?.value.trim();
          if (val) {
            d.checklist.push(val);
            renderTemplateEditorModal();
            document.getElementById('tplNewChkInput')?.focus();
          }
          return;
        }
        if (e.target.id === 'resetTplEditorBtn') {
          if (!d.id || !d.builtin) return;
          if (!(await uiConfirm('确认将该默认模板恢复为初始内容吗？当前修改将被覆盖。', { title: '恢复默认模板', confirmText: '恢复默认' }))) {
            return;
          }
          try {
            const res = await callUiAction('reset_template', { templateId: d.id });
            state.templates = res.templates;
            const restored = state.templates.find((x) => x.id === d.id);
            if (restored) {
              openTemplateEditor(restored, false);
            } else {
              document.getElementById('tplEditorBackdrop').classList.add('hidden');
              state.tplDraft = null;
            }
            if (state.catalogOpen) renderCatalogModal();
            if (state.view === 'settings') renderSettingsPane();
            if (state.composer) renderCreateModal();
            showToast('已恢复默认模板');
          } catch (err) {
            showToast(err.message);
          }
          return;
        }
        if (e.target.id === 'saveTplEditorBtn') {
          syncTplDraftInputs();
          const pending = document.getElementById('tplNewChkInput')?.value.trim();
          if (pending) d.checklist.push(pending);
          if (!d.name.trim()) return showToast('请输入模板名称');
          try {
            const res = await callUiAction('save_template', d);
            state.templates = res.templates;
            document.getElementById('tplEditorBackdrop').classList.add('hidden');
            state.tplDraft = null;
            if (state.catalogOpen) renderCatalogModal();
            if (state.view === 'settings') renderSettingsPane();
            if (state.composer) renderCreateModal();
            showToast('模板已保存');
          } catch (err) {
            showToast(err.message);
          }
        }
      });

      document.getElementById('tplEditorBackdrop').addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target.id === 'tplNewChkInput' && state.tplDraft) {
          e.preventDefault();
          syncTplDraftInputs();
          const val = e.target.value.trim();
          if (val) {
            state.tplDraft.checklist.push(val);
            renderTemplateEditorModal();
            document.getElementById('tplNewChkInput')?.focus();
          }
        }
      });

      /* Settings Events */
      document.getElementById('settingsNav').addEventListener('click', async (e) => {
        const btn = e.target.closest('button[data-tab]');
        if (!btn) return;
        state.settingsTab = btn.dataset.tab;
        renderSettingsPane();
        if (state.settingsTab === 'connectors' && typeof loadConnectorsCatalog === 'function') {
          await loadConnectorsCatalog('');
          if (state.view === 'settings' && state.settingsTab === 'connectors') {
            renderSettingsPane();
          }
        }
      });

      document.getElementById('settingsContent').addEventListener('focusin', (e) => {
        if (e.target?.matches?.('textarea[data-prompt-editor], #uiVerifyPromptInput')) {
          state.lastFocusedPromptInputId = e.target.id || '';
        }
      });

      document.getElementById('settingsContent').addEventListener('input', (e) => {
        const ta = e.target?.closest?.('textarea[data-prompt-editor]');
        if (!ta) return;
        const prefKey = ta.dataset.promptEditor;
        const kind = ta.dataset.promptKind || 'fast';
        const val = ta.value;
        const warnEl = document.querySelector(`[data-prompt-warn="${prefKey}"]`);
        if (warnEl) {
          const warnHtml = getPromptMissingGuard(kind, val);
          warnEl.classList.toggle('hidden', !warnHtml);
          if (warnHtml) warnEl.innerHTML = `<span>⚠ ${warnHtml}</span>`;
        }
        const prevEl = document.querySelector(`[data-prompt-preview="${prefKey}"]`);
        if (prevEl) {
          prevEl.textContent = renderDispatchPromptPreviewText(val);
        }
      });

      document.getElementById('settingsContent').addEventListener('change', async (e) => {
        if (e.target.id === 'settingsScopeSelect') {
          state.settingsScope = e.target.value || '__GLOBAL__';
          if (state.settingsScope !== '__GLOBAL__') {
            state.projectConfigWorkspace = state.settingsScope;
            await ensureProjectConfigLoaded(true);
          }
          renderSettingsPane();
          return;
        }
        const projPrefKey = e.target.dataset?.projPrefSelect;
        if (projPrefKey) {
          const scopeWs = e.target.dataset.scopeWs || resolveSettingsScope();
          if (scopeWs && scopeWs !== '__GLOBAL__') {
            const val = e.target.value;
            const res = await callUiAction('save_project_preferences', {
              workspacePath: scopeWs,
              patch: { [projPrefKey]: val },
            });
            state.projectPreferences = res.projectPreferences || {};
            renderSettingsPane();
            showToast('项目专属设置已保存');
          }
          return;
        }
        const scSel = e.target.dataset?.scenarioSelect || e.target.dataset?.scenarioInput;
        if (scSel) {
          const [scKey, field] = scSel.split('.');
          const scopeWs = e.target.dataset.scenarioScope || resolveSettingsScope();
          const val = e.target.value;
          if (scKey && field) {
            const patch = { scenarios: { [scKey]: { [field]: val } } };
            if (scopeWs && scopeWs !== '__GLOBAL__') {
              const res = await callUiAction('save_project_preferences', { workspacePath: scopeWs, patch });
              state.projectPreferences = res.projectPreferences || {};
              showToast('项目场景规则已保存');
            } else {
              const res = await callUiAction('save_preferences', patch);
              state.preferences = res.preferences;
              showToast('全局场景规则已保存');
            }
            renderSettingsPane();
          }
          return;
        }
        if (e.target.id === 'projCfgStrict') {
          const wrap = document.getElementById('projStrictDetailsWrap');
          if (wrap) wrap.classList.toggle('is-dimmed', !e.target.checked);
          return;
        }
        const selKey = e.target.dataset?.prefSelect;
        if (selKey) {
          const val = e.target.value;
          const res = await callUiAction('save_preferences', { [selKey]: val });
          state.preferences = res.preferences;
          syncEffectiveTheme();
          if (selKey === 'defaultDispatchTarget') {
            await Promise.all([refreshSnapshot(true), ensureProjectConfigLoaded(true)]);
            if (state.view === 'settings') renderSettingsPane();
          } else if (selKey === 'defaultModelSelect' || selKey === 'branchPreset') {
            renderSettingsPane();
          }
          showToast('设置已保存');
          return;
        }
        const numKey = e.target.dataset?.prefNumber;
        if (numKey) {
          const val = Number(e.target.value);
          const res = await callUiAction('save_preferences', { [numKey]: val });
          state.preferences = res.preferences;
          await refreshSnapshot(true);
          showToast('设置已保存');
          return;
        }
        const togKey = e.target.dataset?.prefToggle;
        if (togKey) {
          const val = Boolean(e.target.checked);
          const res = await callUiAction('save_preferences', { [togKey]: val });
          state.preferences = res.preferences;
          syncEffectiveTheme();
          renderHeader();
          if (togKey === 'enableAutoCodeReview' && state.view === 'settings') {
            renderSettingsPane();
          }
          showToast('设置已保存');
          return;
        }
        if (e.target.id === 'importFileInput' && e.target.files?.[0]) {
          try {
            const rawText = await e.target.files[0].text();
            const backup = JSON.parse(rawText);
            const preview = await callUiAction('import_backup', { backup, previewOnly: true });
            const ok = await uiConfirm(
              `导入预览：共 ${preview.total} 条任务（新增 ${preview.newCount} 条，更新已有 ${preview.overwriteCount} 条）。备份含 ${preview.featureCount || 0} 条功能记录，同名记录保留当前值，恢复的可用记录需复验。确认恢复吗？`,
              { title: '恢复备份数据', confirmText: '确认恢复' }
            );
            if (ok) {
              await callUiAction('import_backup', { backup, previewOnly: false });
              await refreshSnapshot(false);
              showToast('备份数据已恢复');
            }
          } catch (err) {
            showToast(err.message || '备份文件解析失败');
          }
          e.target.value = '';
        }
      });

      document.getElementById('settingsContent').addEventListener('click', async (e) => {
        if (e.target.id === 'btnAddTagDef') {
          const nameInp = document.getElementById('newTagNameInput');
          const colorSel = document.getElementById('newTagColorSelect');
          const name = nameInp?.value.trim() || '';
          const color = colorSel?.value || 'slate';
          if (!name) return showToast('请输入新标签名称');
          try {
            const res = await callUiAction('upsert_tag', { name, color });
            state.tagCatalog = res.tagCatalog || state.tagCatalog;
            if (Array.isArray(res.tasks)) state.tasks = res.tasks;
          if (res.overviewTasks) state.overviewTasks = res.overviewTasks;
            state.lastTagFilterSig = '';
            renderSettingsPane();
            showToast(`已添加标签「${name}」`);
          } catch (err) {
            showToast(err.message);
          }
          return;
        }
        if (e.target.id === 'btnResetTagCatalog') {
          try {
            const res = await callUiAction('reset_tags', {});
            state.tagCatalog = res.tagCatalog || state.tagCatalog;
            state.lastTagFilterSig = '';
            renderSettingsPane();
            showToast('已补齐默认预设标签');
          } catch (err) {
            showToast(err.message);
          }
          return;
        }
        const saveTagBtn = e.target.closest('[data-tag-save]');
        if (saveTagBtn) {
          const oldName = saveTagBtn.dataset.tagSave;
          const row = saveTagBtn.closest('[data-tag-row]');
          const nextName = row?.querySelector('[data-tag-rename-input]')?.value.trim() || '';
          const nextColor = row?.querySelector('[data-tag-color-select]')?.value || 'slate';
          if (!nextName) return showToast('标签名称不能为空');
          try {
            const res = await callUiAction('upsert_tag', { oldName, name: nextName, color: nextColor });
            state.tagCatalog = res.tagCatalog || state.tagCatalog;
            if (Array.isArray(res.tasks)) state.tasks = res.tasks;
          if (res.overviewTasks) state.overviewTasks = res.overviewTasks;
            if (Array.isArray(res.templates)) state.templates = res.templates;
            if (state.tagFilter && state.tagFilter.toLowerCase() === oldName.toLowerCase()) {
              state.tagFilter = nextName;
            }
            state.lastTagFilterSig = '';
            renderSettingsPane();
            showToast(oldName === nextName ? `已更新标签「${nextName}」配色` : `已将标签「${oldName}」改名为「${nextName}」并同步所有任务`);
          } catch (err) {
            showToast(err.message);
          }
          return;
        }
        const delTagBtn = e.target.closest('[data-tag-delete]');
        if (delTagBtn) {
          const targetName = delTagBtn.dataset.tagDelete;
          const cnt = Number(delTagBtn.dataset.tagCount || 0);
          let removeFromTasks = false;
          if (cnt > 0) {
            const choice = await openAppDialog({
              mode: 'confirm',
              title: `删除标签「${targetName}」`,
              message: `有 ${cnt} 张任务卡片正在使用标签「${targetName}」。请选择删除范围：`,
              altText: '仅从预设库移除',
              confirmText: '同时从卡片移除',
              danger: true,
            });
            if (choice.action === 'cancel') return;
            removeFromTasks = choice.action === 'confirm';
          } else if (
            !(await uiConfirm(`确认删除预设标签「${targetName}」吗？`, {
              title: '删除预设标签',
              confirmText: '删除',
              danger: true,
            }))
          ) {
            return;
          }
          try {
            const res = await callUiAction('delete_tag', { name: targetName, removeFromTasks });
            state.tagCatalog = res.tagCatalog || state.tagCatalog;
            if (Array.isArray(res.tasks)) state.tasks = res.tasks;
          if (res.overviewTasks) state.overviewTasks = res.overviewTasks;
            if (Array.isArray(res.templates)) state.templates = res.templates;
            if (removeFromTasks && state.tagFilter && state.tagFilter.toLowerCase() === targetName.toLowerCase()) {
              state.tagFilter = '';
            }
            state.lastTagFilterSig = '';
            renderSettingsPane();
            showToast(removeFromTasks ? `已删除标签「${targetName}」并从任务卡片移除` : `已从预设库删除标签「${targetName}」`);
          } catch (err) {
            showToast(err.message);
          }
          return;
        }
        if (e.target.id === 'btnNewCustomTpl') {
          openTemplateEditor(null, false);
          return;
        }
        const useNow = e.target.closest('[data-use-tpl-now]');
        if (useNow) {
          state.view = 'board';
          renderBoardOrSettings(true);
          openCreateModal(useNow.dataset.useTplNow);
          return;
        }
        const cloneBtn = e.target.closest('[data-clone-tpl]');
        if (cloneBtn) {
          const src = state.templates.find((x) => x.id === cloneBtn.dataset.cloneTpl);
          if (src) openTemplateEditor(src, true);
          return;
        }
        const editBtn = e.target.closest('[data-edit-tpl]');
        if (editBtn) {
          const src = state.templates.find((x) => x.id === editBtn.dataset.editTpl);
          if (src) openTemplateEditor(src, false);
          return;
        }
        if (e.target.id === 'btnResetAllTemplates') {
          if (!(await uiConfirm('确认将所有已修改的默认模板恢复为初始内容吗？自定义新建的模板不受影响。', { title: '恢复全部默认模板', confirmText: '恢复默认' }))) {
            return;
          }
          try {
            const res = await callUiAction('reset_template', {});
            state.templates = res.templates;
            renderSettingsPane();
            if (state.composer) renderCreateModal();
            showToast('已恢复全部默认模板');
          } catch (err) {
            showToast(err.message);
          }
          return;
        }
        const resetTpl = e.target.closest('[data-reset-tpl]');
        if (resetTpl) {
          if (!(await uiConfirm('确认将该默认模板恢复为初始内容吗？', { title: '恢复默认模板', confirmText: '恢复默认' }))) {
            return;
          }
          try {
            const res = await callUiAction('reset_template', { templateId: resetTpl.dataset.resetTpl });
            state.templates = res.templates;
            renderSettingsPane();
            if (state.composer) renderCreateModal();
            showToast('已恢复默认模板');
          } catch (err) {
            showToast(err.message);
          }
          return;
        }
        const delTpl = e.target.closest('[data-del-tpl]');
        if (delTpl) {
          const res = await callUiAction('delete_template', { templateId: delTpl.dataset.delTpl });
          state.templates = res.templates;
          renderSettingsPane();
          showToast('模板已删除');
          return;
        }
        if (e.target.id === 'btnSaveBugfixPrefix') {
          const scopeWs = e.target.dataset.scenarioScope || resolveSettingsScope();
          const raw = (document.getElementById('bugfixBranchPrefixInput')?.value || '').trim();
          const patch = { scenarios: { bugfix: { branchPrefix: raw } } };
          if (scopeWs && scopeWs !== '__GLOBAL__') {
            const res = await callUiAction('save_project_preferences', { workspacePath: scopeWs, patch });
            state.projectPreferences = res.projectPreferences || {};
            showToast(raw ? '项目缺陷修复前缀已保存' : '已恢复跟随「功能开发」前缀');
          } else {
            const res = await callUiAction('save_preferences', patch);
            state.preferences = res.preferences;
            showToast(raw ? '全局缺陷修复前缀已保存' : '已恢复跟随「功能开发」前缀');
          }
          renderSettingsPane();
          return;
        }
        if (e.target.id === 'btnSaveScopedBranchPrefix') {
          const scopeWs = e.target.dataset.scopeWs || resolveSettingsScope();
          const raw = (document.getElementById('prefBranchPrefixInput')?.value || '').trim();
          if (scopeWs && scopeWs !== '__GLOBAL__') {
            const res = await callUiAction('save_project_preferences', {
              workspacePath: scopeWs,
              patch: { branchPrefix: raw },
            });
            state.projectPreferences = res.projectPreferences || {};
            renderSettingsPane();
            showToast(raw ? '项目分支前缀已保存' : '已恢复跟随全局分支前缀');
          }
          return;
        }
        if (e.target.id === 'btnResetScopedProjectPrefs') {
          const scopeWs = e.target.dataset.scopeWs || resolveSettingsScope();
          if (scopeWs && scopeWs !== '__GLOBAL__') {
            const res = await callUiAction('reset_project_preferences', { workspacePath: scopeWs });
            state.projectPreferences = res.projectPreferences || {};
            renderSettingsPane();
            showToast('已恢复该项目全部跟随全局默认');
          }
          return;
        }
        if (e.target.id === 'btnSaveUiVerifyPrompt' || e.target.id === 'btnClearUiVerifyPrompt') {
          const val =
            e.target.id === 'btnClearUiVerifyPrompt'
              ? ''
              : (document.getElementById('uiVerifyPromptInput')?.value || '').trim();
          const res = await callUiAction('save_preferences', { uiVerificationPrompt: val });
          state.preferences = res.preferences;
          renderSettingsPane();
          showToast(val ? 'UI 验收指引已保存' : '已恢复默认 UI 验收指引');
          return;
        }
        const varChip = e.target.closest('[data-insert-placeholder]');
        if (varChip) {
          const token = varChip.dataset.insertPlaceholder || '';
          const targetId = state.lastFocusedPromptInputId || 'promptEditorFast';
          const ta = document.getElementById(targetId);
          if (ta && ta.tagName === 'TEXTAREA') {
            const start = Number.isInteger(ta.selectionStart) ? ta.selectionStart : ta.value.length;
            const end = Number.isInteger(ta.selectionEnd) ? ta.selectionEnd : ta.value.length;
            ta.value = ta.value.slice(0, start) + token + ta.value.slice(end);
            ta.focus();
            ta.setSelectionRange(start + token.length, start + token.length);
            ta.dispatchEvent(new Event('input', { bubbles: true }));
            showToast(`已插入 ${token}`);
          } else {
            await copyText(token);
            showToast(`已复制 ${token}`);
          }
          return;
        }
        const savePromptBtn = e.target.closest('[data-save-prompt-key]');
        if (savePromptBtn) {
          const prefKey = savePromptBtn.dataset.savePromptKey;
          const kind = savePromptBtn.dataset.promptKind || 'fast';
          const ta = document.querySelector(`textarea[data-prompt-editor="${prefKey}"]`);
          if (ta && prefKey) {
            const raw = ta.value.trim();
            const defVal = getDefaultDispatchPrompt(kind).trim();
            const toSave = !raw || raw === defVal ? '' : raw;
            const res = await callUiAction('save_preferences', { [prefKey]: toSave });
            state.preferences = res.preferences;
            renderSettingsPane();
            showToast(toSave ? '派发模板已保存' : '内容与默认一致，已使用内置默认模板');
          }
          return;
        }
        const resetPromptBtn = e.target.closest('[data-reset-prompt-key]');
        if (resetPromptBtn) {
          const prefKey = resetPromptBtn.dataset.resetPromptKey;
          if (prefKey) {
            const res = await callUiAction('save_preferences', { [prefKey]: '' });
            state.preferences = res.preferences;
            renderSettingsPane();
            showToast('已恢复默认派发模板');
          }
          return;
        }
        if (e.target.id === 'btnResetAllDispatchPrompts') {
          const ok = await uiConfirm('确定将所有派发提示词与 UI 验收指引恢复为内置默认吗？', {
            title: '全部恢复默认',
            confirmText: '恢复默认',
          });
          if (!ok) return;
          const res = await callUiAction('save_preferences', {
            dispatchPromptFast: '',
            dispatchPromptPlan: '',
            dispatchPromptSubagent: '',
            dispatchPromptTriage: '',
            dispatchPromptCodeReview: '',
            uiVerificationPrompt: '',
          });
          state.preferences = res.preferences;
          renderSettingsPane();
          showToast('全部派发提示词已恢复默认');
          return;
        }
        if (e.target.id === 'btnCheckUpdate') {
          const btn = e.target;
          btn.disabled = true;
          btn.textContent = '检查中…';
          try {
            const res = await callUiAction('check_update', { force: true });
            state.updateStatus = res.updateStatus || state.updateStatus;
            renderHeader();
            renderSettingsPane();
            showToast(
              state.updateStatus?.error
                ? state.updateStatus.error
                : state.updateStatus?.hasUpdate
                  ? `发现新版本 v${state.updateStatus.latestVersion}`
                  : '当前已是最新版本'
            );
          } catch (err) {
            btn.disabled = false;
            btn.textContent = '检查更新';
            showToast(err.message);
          }
          return;
        }
        if (e.target.id === 'btnApplyUpdate') {
          const btn = e.target;
          btn.disabled = true;
          btn.textContent = '更新中…';
          try {
            const res = await callUiAction('apply_update', {});
            if (res.updateStatus) state.updateStatus = res.updateStatus;
            renderHeader();
            renderSettingsPane();
            showToast(res.message || '插件已更新，后台将自动热重载');
            if (res.changed) {
              setTimeout(() => {
                pollDigestTick().catch(() => {});
              }, 1800);
            }
          } catch (err) {
            btn.disabled = false;
            btn.textContent = '立即更新';
            showToast(err.message);
          }
          return;
        }
        if (e.target.id === 'btnExportBackup') {
          try {
            const res = await callUiAction('export_backup', {});
            if (res.backupsDir) state.backupsDir = res.backupsDir;
            if (Array.isArray(res.savedBackups)) state.savedBackups = res.savedBackups;
            if (res.savedPath) state.lastBackupPath = res.savedPath;
            state.maintFoldOpen = true;
            renderSettingsPane();
            const out = document.getElementById('maintResultBox');
            if (out && res.savedPath) {
              out.classList.remove('hidden');
              out.textContent = `备份已保存到本地：\n${res.savedPath}`;
            }
            try {
              const blob = new Blob([JSON.stringify(res.backup, null, 2)], { type: 'application/json' });
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              a.download = res.fileName || `taskboard-backup-${new Date().toISOString().slice(0, 10)}.json`;
              a.click();
              setTimeout(() => URL.revokeObjectURL(url), 10000);
            } catch {}
            showToast(res.savedPath ? `已保存备份：${res.fileName}` : '备份已导出');
          } catch (err) {
            showToast(err.message || '导出备份失败');
          }
          return;
        }
        if (e.target.id === 'btnRevealBackupDir') {
          try {
            const res = await callUiAction('reveal_backup', { filePath: state.lastBackupPath || '' });
            if (!res.opened) showToast(`备份目录：${res.path || state.backupsDir}`);
          } catch (err) {
            showToast(err.message || '打开目录失败');
          }
          return;
        }
        const copyBackupPath = e.target.closest('[data-backup-copy]')?.dataset?.backupCopy;
        if (copyBackupPath) {
          try {
            await navigator.clipboard.writeText(copyBackupPath);
            showToast('已复制备份文件路径');
          } catch {
            showToast(copyBackupPath);
          }
          return;
        }
        const revealBackupTarget = e.target.closest('[data-backup-reveal]')?.dataset?.backupReveal;
        if (revealBackupTarget) {
          try {
            const res = await callUiAction('reveal_backup', { filePath: revealBackupTarget });
            if (!res.opened) showToast(revealBackupTarget);
          } catch (err) {
            showToast(err.message || '定位文件失败');
          }
          return;
        }
        const restoreBackupPath = e.target.closest('[data-backup-restore]')?.dataset?.backupRestore;
        if (restoreBackupPath) {
          try {
            const preview = await callUiAction('import_backup', { filePath: restoreBackupPath, previewOnly: true });
            const ok = await uiConfirm(
              `导入预览：共 ${preview.total} 条任务（新增 ${preview.newCount} 条，更新已有 ${preview.overwriteCount} 条），含 ${preview.featureCount || 0} 条功能记录、${preview.connectionCount || 0} 个外部连接器。确认恢复吗？`,
              { title: '恢复本地备份', confirmText: '确认恢复' }
            );
            if (ok) {
              await callUiAction('import_backup', { filePath: restoreBackupPath, previewOnly: false });
              await refreshSnapshot(false);
              showToast('备份数据已恢复');
            }
          } catch (err) {
            showToast(err.message || '恢复备份失败');
          }
          return;
        }
        if (e.target.id === 'btnTriggerImport') {
          document.getElementById('importFileInput').click();
          return;
        }
        if (e.target.id === 'btnScanUnused' || e.target.id === 'btnCleanUnused') {
          const cleanUnused = e.target.id === 'btnCleanUnused';
          const res = await callUiAction('scan_health', { cleanUnused });
          const out = document.getElementById('maintResultBox');
          out.classList.remove('hidden');
          if (res.unusedDirs.length === 0 && res.cleaned === 0) {
            out.textContent = '检查完成：当前所有项目均无残留的临时分支目录。';
          } else {
            out.textContent =
              (cleanUnused ? `已安全移除 ${res.cleaned} 个无改动的残留目录。\n` : '') +
              (res.unusedDirs.length
                ? `发现 ${res.unusedDirs.length} 个未关联活动任务的临时目录：\n` +
                  res.unusedDirs.map((d) => `- [${d.project}] ${d.path}`).join('\n')
                : '其余目录均已清理干净。');
          }
        }
      });

      /* Centered Detail Modal Events */
      async function addChecklistItemInDetail() {
        const inp = document.getElementById('detailNewChkInput');
        const text = inp?.value.trim();
        if (!text || !state.activeTask) return;
        syncActiveTaskLiveDraft();
        try {
          const res = await callUiAction('checklist_add', {
            taskId: state.activeTask.id,
            text,
          });
          state.activeTask.checklist = res.checklist;
          renderDetailModal(true);
          document.getElementById('detailNewChkInput')?.focus();
          await refreshSnapshot(true);
        } catch (err) {
          showToast(err.message);
        }
      }

      document.getElementById('detailBackdrop').addEventListener('input', (e) => {
        if (!state.activeTask) return;
        if (
          e.target.id === 'editTitle' ||
          e.target.id === 'editModuleInput' ||
          e.target.id === 'editDesc' ||
          e.target.id === 'editPrompt' ||
          e.target.id === 'editBranchName'
        ) {
          state.detailDirty = true;
          updateDetailDirtyVisual();
        }
      });

      document.getElementById('detailBackdrop').addEventListener('dblclick', (e) => {
        const dblTarget = e.target.closest('[data-dblclick-edit]');
        if (!dblTarget || !state.activeTask) return;
        syncActiveTaskLiveDraft();
        const kind = dblTarget.dataset.dblclickEdit;
        if (kind === 'desc') {
          state.detailDescPreview = false;
          renderDetailModal(true);
          document.getElementById('editDesc')?.focus();
        } else if (kind === 'prompt') {
          state.detailPromptEditing = true;
          renderDetailModal(true);
          document.getElementById('editPrompt')?.focus();
        }
      });

      document.getElementById('detailBackdrop').addEventListener('change', async (e) => {
        if (!state.activeTask) return;
        if (e.target.id === 'editModelSelect') {
          const nextModel = e.target.value;
          const effEl = document.getElementById('editEffortSelect');
          if (effEl) {
            effEl.innerHTML = buildEffortSelectOptionsHtml(nextModel, effEl.value);
            effEl.disabled = getEffortsForModel(nextModel).length <= 1;
          }
          state.detailDirty = true;
          updateDetailDirtyVisual();
        } else if (e.target.id === 'editCronSelect' && e.target.value === '__CUSTOM_CRON__') {
          const expr = await uiPrompt(
            '请输入 5 段式 Cron 定时表达式（分 时 日 月 周）：',
            state.activeTask.cronExpr || '0 9 * * *',
            { title: '自定义定时表达式', placeholder: '例如 30 9 * * 1-5' }
          );
          if (expr && expr.trim()) {
            const opt = document.createElement('option');
            opt.value = expr.trim();
            opt.textContent = `自定义 (${expr.trim()})`;
            opt.selected = true;
            e.target.insertBefore(opt, e.target.firstChild);
            state.detailDirty = true;
            updateDetailDirtyVisual();
          } else {
            e.target.value = state.activeTask.cronExpr || '';
          }
        } else if (e.target.id === 'detailAddDepSelect' && e.target.value) {
          syncActiveTaskLiveDraft();
          const nextDeps = [...new Set([...(state.activeTask.dependencies || []).map((d) => d.id), e.target.value])];
          try {
            const res = await callUiAction('update_task', {
              taskId: state.activeTask.id,
              blockedBy: nextDeps,
            });
            state.activeTask.dependencies = res.task.dependencies;
            state.activeTask.version = res.task.version;
            renderDetailModal(true);
            await refreshSnapshot(true);
            showToast('已添加前置依赖');
          } catch (err) {
            showToast(err.message);
            e.target.value = '';
          }
        } else if (e.target.id === 'dispatchSessionSelect') {
          const sideSel = document.getElementById('editTargetConvSelect');
          if (sideSel) sideSel.value = e.target.value;
          state.activeTask.targetConversationId = e.target.value || null;
        } else if (e.target.id === 'editTargetConvSelect') {
          const topSel = document.getElementById('dispatchSessionSelect');
          if (topSel) topSel.value = e.target.value;
          state.activeTask.targetConversationId = e.target.value || null;
          state.detailDirty = true;
          updateDetailDirtyVisual();
        } else if (
          e.target.id === 'editStatus' ||
          e.target.id === 'editPriority' ||
          e.target.id === 'editTrack' ||
          e.target.id === 'editEffortSelect' ||
          e.target.id === 'editSpecPath' ||
          e.target.id === 'editIsoSelect' ||
          e.target.id === 'editCronSelect'
        ) {
          state.detailDirty = true;
          if (e.target.id === 'editIsoSelect') {
            syncActiveTaskLiveDraft();
            renderDetailModal(true);
          } else {
            updateDetailDirtyVisual();
          }
        }
      });

      document.getElementById('settingsContent').addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target.id === 'newTagNameInput') {
          e.preventDefault();
          document.getElementById('btnAddTagDef')?.click();
          return;
        }
        if (e.key === 'Enter' && e.target.dataset?.tagRenameInput) {
          e.preventDefault();
          e.target.closest('[data-tag-row]')?.querySelector('[data-tag-save]')?.click();
        }
      });

      document.getElementById('detailBackdrop').addEventListener('keydown', async (e) => {
        if (e.key === 'Enter' && e.target.id === 'detailCustomTagInput' && state.activeTask) {
          e.preventDefault();
          syncActiveTaskLiveDraft();
          const val = e.target.value.trim();
          if (val) {
            state.activeTask.tags = addTagToList(state.activeTask.tags || [], val);
            state.detailDirty = true;
            renderDetailModal(true);
            document.getElementById('detailCustomTagInput')?.focus();
          }
          return;
        }
        if (e.key === 'Enter' && e.target.id === 'detailNewChkInput') {
          e.preventDefault();
          await addChecklistItemInDetail();
        }
      });

      document.getElementById('detailBackdrop').addEventListener('click', async (e) => {
        const detailTagBtn = e.target.closest('[data-tag-toggle-scope="detail"]');
        if (detailTagBtn && state.activeTask) {
          syncActiveTaskLiveDraft();
          state.activeTask.tags = toggleTagInList(state.activeTask.tags || [], detailTagBtn.dataset.tagName);
          state.detailDirty = true;
          renderDetailModal(true);
          return;
        }

        if (e.target.id === 'detailAddTagBtn' && state.activeTask) {
          syncActiveTaskLiveDraft();
          const inp = document.getElementById('detailCustomTagInput');
          const val = inp?.value.trim();
          if (val) {
            state.activeTask.tags = addTagToList(state.activeTask.tags || [], val);
            state.detailDirty = true;
            renderDetailModal(true);
            document.getElementById('detailCustomTagInput')?.focus();
          }
          return;
        }

        if (
          e.target.id === 'detailBackdrop' ||
          e.target.closest('#closeDetailModalBtn') ||
          e.target.id === 'btnFooterCloseDetail'
        ) {
          document.getElementById('detailBackdrop').classList.add('hidden');
          state.activeTask = null;
          state.detailDirty = false;
          return;
        }

        const mdCopyBtn = e.target.closest('[data-md-copy-code]');
        if (mdCopyBtn) {
          e.stopPropagation();
          const codeEl = mdCopyBtn.closest('.md-code-block')?.querySelector('pre code');
          if (codeEl) {
            await copyText(codeEl.textContent || '', '代码');
            const prevLabel = mdCopyBtn.textContent;
            mdCopyBtn.textContent = '已复制 ✓';
            setTimeout(() => {
              mdCopyBtn.textContent = prevLabel;
            }, 1400);
          }
          return;
        }

        const mdTaskRefBtn = e.target.closest('.md-task-ref[data-open-task]');
        if (mdTaskRefBtn) {
          e.stopPropagation();
          const refId = mdTaskRefBtn.dataset.openTask;
          if (refId) openTaskModal(refId, 'overview');
          return;
        }

        const copyBtn = e.target.closest('[data-copy-text]');
        if (copyBtn) {
          copyText(copyBtn.dataset.copyText, copyBtn.dataset.copyLabel || '内容');
          return;
        }

        const jumpBtn = e.target.closest('[data-jump-task]');
        if (jumpBtn) {
          openTaskModal(jumpBtn.dataset.jumpTask, 'overview');
          return;
        }

        const descModeBtn = e.target.closest('[data-detail-desc-mode]');
        if (descModeBtn && state.activeTask) {
          syncActiveTaskLiveDraft();
          state.detailDescPreview = descModeBtn.dataset.detailDescMode === 'preview';
          renderDetailModal(true);
          if (!state.detailDescPreview) {
            document.getElementById('editDesc')?.focus();
          }
          return;
        }

        if (e.target.closest('#btnExpandPromptEdit') && state.activeTask) {
          syncActiveTaskLiveDraft();
          state.detailPromptEditing = true;
          renderDetailModal(true);
          document.getElementById('editPrompt')?.focus();
          return;
        }

        const promptModeBtn = e.target.closest('[data-detail-prompt-mode]');
        if (promptModeBtn && state.activeTask) {
          syncActiveTaskLiveDraft();
          state.detailPromptEditing = promptModeBtn.dataset.detailPromptMode === 'edit';
          renderDetailModal(true);
          if (state.detailPromptEditing) {
            document.getElementById('editPrompt')?.focus();
          }
          return;
        }

        const rmDetailDep = e.target.closest('[data-detail-rm-dep]');
        if (rmDetailDep && state.activeTask) {
          syncActiveTaskLiveDraft();
          const rmId = rmDetailDep.dataset.detailRmDep;
          const nextDeps = (state.activeTask.dependencies || []).map((d) => d.id).filter((id) => id !== rmId);
          try {
            const res = await callUiAction('update_task', {
              taskId: state.activeTask.id,
              blockedBy: nextDeps,
            });
            state.activeTask.dependencies = res.task.dependencies;
            state.activeTask.version = res.task.version;
            renderDetailModal(true);
            await refreshSnapshot(true);
          } catch (err) {
            showToast(err.message);
          }
          return;
        }

        const delChkBtn = e.target.closest('[data-del-chk-item]');
        if (delChkBtn && state.activeTask) {
          syncActiveTaskLiveDraft();
          try {
            const res = await callUiAction('checklist_remove', {
              taskId: state.activeTask.id,
              itemId: delChkBtn.dataset.delChkItem,
            });
            state.activeTask.checklist = res.checklist;
            renderDetailModal(true);
            await refreshSnapshot(true);
          } catch (err) {
            showToast(err.message);
          }
          return;
        }

        const dtab = e.target.closest('button[data-dtab]');
        if (dtab && state.activeTask) {
          syncActiveTaskLiveDraft();
          state.detailTab = dtab.dataset.dtab;
          renderDetailModal();
          if (state.detailTab === 'diff') {
            if (!state.diffCache) loadTaskDiff(state.activeTask.id);
            if (state.artifactGroupExpanded?.heatmap || state.artifactGroupExpanded?.device) {
              loadTaskArtifacts(state.activeTask);
            }
          }
          if (state.detailTab === 'spec' && !state.specCache) loadTaskSpec();
          return;
        }

        const artGrpBtn = e.target.closest('[data-artifact-group-toggle]');
        if (artGrpBtn) {
          const grpKey = artGrpBtn.dataset.artifactGroupToggle;
          if (grpKey) {
            const nextOpen = !Boolean(state.artifactGroupExpanded?.[grpKey]);
            state.artifactGroupExpanded = {
              ...(state.artifactGroupExpanded || {}),
              [grpKey]: nextOpen,
            };
            renderDetailModal(true);
            if (nextOpen && state.activeTask) {
              loadTaskArtifacts(state.activeTask);
            }
          }
          return;
        }

        const artExpandAllBtn = e.target.closest('[data-artifact-expand-all]');
        if (artExpandAllBtn) {
          const shouldExpand = artExpandAllBtn.dataset.artifactExpandAll === 'expand';
          state.artifactGroupExpanded = { heatmap: shouldExpand, device: shouldExpand };
          renderDetailModal(true);
          if (shouldExpand && state.activeTask) {
            loadTaskArtifacts(state.activeTask);
          }
          return;
        }

        const lbCard = e.target.closest('[data-lightbox-key]');
        if (lbCard) {
          const key = lbCard.dataset.lightboxKey;
          const prev = state.artifactPreviews[key];
          if (prev?.ok && prev.dataUrl) {
            openArtifactLightbox(lbCard.dataset.lightboxLabel, lbCard.dataset.lightboxPath, prev.dataUrl, key);
          }
          return;
        }

        const chkItem = e.target.closest('input[data-chk-item]');
        if (chkItem && state.activeTask) {
          syncActiveTaskLiveDraft();
          try {
            const res = await callUiAction('checklist_toggle', {
              taskId: state.activeTask.id,
              itemId: chkItem.dataset.chkItem,
              checked: chkItem.checked,
            });
            state.activeTask.checklist = res.checklist;
            renderDetailModal(true);
            await refreshSnapshot(true);
          } catch (err) {
            showToast(err.message);
          }
          return;
        }

        if (e.target.id === 'detailAddChkBtn') {
          await addChecklistItemInDetail();
          return;
        }

        if (e.target.id === 'btnToggleSpecRaw') {
          state.specRawMode = !state.specRawMode;
          renderDetailModal(true);
          return;
        }

        if (!state.activeTask) return;
        const taskId = state.activeTask.id;

        try {
          if (e.target.id === 'btnSaveDetail') {
            await saveActiveDetailEdits();
          } else if (e.target.id === 'btnResetStuckTask') {
            const res = await callUiAction('move_status', { taskId, toStatus: 'pending' });
            state.activeTask = res.task;
            state.detailDirty = false;
            renderDetailModal(true);
            await refreshSnapshot(true);
            showToast('已停止并移回「待处理」');
          } else if (e.target.id === 'btnRevertToReview' || e.target.id === 'btnRevertToReviewBanner') {
            const res = await callUiAction('move_status', { taskId, toStatus: 'review', revertFromDone: true });
            state.activeTask = res.task;
            state.detailDirty = false;
            renderDetailModal(true);
            await refreshSnapshot(true);
            showToast(`已撤回完成，${taskId} 回到「待确认」`);
          } else if (e.target.id === 'btnArchiveSingle') {
            await callUiAction('delete_single_task', { taskId, operation: 'archive' });
            document.getElementById('detailBackdrop').classList.add('hidden');
            state.activeTask = null;
            state.detailDirty = false;
            await refreshSnapshot(true);
            showToast(`已归档任务 ${taskId}`);
          } else if (e.target.id === 'btnDeleteSingle') {
            if (
              !(await uiConfirm(`确认删除任务 ${taskId} 吗？删除后无法恢复。`, {
                title: '删除任务',
                confirmText: '确认删除',
                danger: true,
              }))
            ) {
              return;
            }
            await callUiAction('delete_single_task', { taskId, operation: 'delete' });
            document.getElementById('detailBackdrop').classList.add('hidden');
            state.activeTask = null;
            state.detailDirty = false;
            await refreshSnapshot(true);
            showToast(`已删除任务 ${taskId}`);
          } else if (e.target.id === 'btnDrawerInitAgents') {
            const res = await callUiAction('init_agents_md', { workspacePath: state.activeTask.workspacePath });
            state.projects = res.projects || state.projects;
            const upd = await callUiAction('update_task', { taskId, specPath: 'AGENTS.md' });
            state.activeTask = upd.task;
            await loadTaskSpec();
            showToast('已在项目根目录生成 AGENTS.md');
          } else if (e.target.id === 'btnReloadSpec') {
            loadTaskSpec();
          } else if (e.target.closest('#btnDispatchTask')) {
            const targetConv = document.getElementById('dispatchSessionSelect')?.value || '';
            const wsPath = state.activeTask.workspacePath;
            if (state.detailDirty) {
              await saveActiveDetailEdits(true);
            }
            const dRes = await dispatchTaskWithRouting({
              taskId,
              workspacePath: wsPath,
              targetSelection: targetConv,
            });
            if (!dRes.launched) return;
            showToast(dRes.toast || '已开始执行任务');
            document.getElementById('detailBackdrop').classList.add('hidden');
            state.activeTask = null;
            state.detailDirty = false;
            await refreshSnapshot(true);
          } else if (e.target.id === 'btnApproveAndRun' || e.target.id === 'btnApproveOnly') {
            const dispatchNow = e.target.id === 'btnApproveAndRun';
            const wsPath = state.activeTask.workspacePath;
            const plan = dispatchNow ? resolveDispatchPlan(wsPath, state.activeTask.targetConversationId || '') : null;
            const res = await callUiAction('approve_plan', {
              taskId,
              dispatchNow,
              targetConversationId: plan?.kind === 'project_session' ? plan.conversationId : undefined,
              skipQueue: Boolean(dispatchNow && plan?.kind === 'project_new'),
            });
            state.activeTask = res.task;
            let dispatchToast = '';
            if (dispatchNow && plan?.kind === 'project_new' && res.dispatchPrompt) {
              const apiCreated = await tryCreateProjectNewConversation(taskId, wsPath, res.dispatchPrompt);
              if (apiCreated) {
                dispatchToast = apiCreated.toast || '';
              } else {
                let ok = false;
                if (canHostCreateProjectConversation(wsPath)) {
                  ok = await launchBackgroundConversation(res.dispatchPrompt);
                }
                if (!ok) {
                  const fb = await fallbackProjectDispatchWhenHostUnavailable(taskId, wsPath, res.dispatchPrompt);
                  dispatchToast = fb.toast || '';
                }
              }
            }
            renderDetailModal(true);
            await refreshSnapshot(true);
            showToast(dispatchNow ? dispatchToast || '方案已通过并开始执行' : '方案已通过');
          } else if (e.target.id === 'btnAskPlanRevise' || e.target.id === 'btnRejectCode') {
            const isPlanRevise = e.target.id === 'btnAskPlanRevise';
            const dlg = await openAppDialog({
              mode: 'prompt',
              multiline: true,
              required: true,
              title: isPlanRevise ? '退回修改方案' : '退回修改',
              message: isPlanRevise
                ? '写下需要调整的地方，AI 会重新生成实施方案：'
                : '写下发现的问题，AI 会按意见继续修改：',
              placeholder: isPlanRevise
                ? '例如：方案范围太大，本次只改接口部分…'
                : '可分点填写，例如：\n1. 弹窗宽度还是偏窄\n2. 某个按钮点击后未刷新状态…',
              hint: '快捷键：⌘/Ctrl + Enter 提交，Esc 取消',
              checkboxes: [
                { key: 'wakeAgent', label: '立即让 AI 开始修改', checked: true },
                { key: 'forceNewConversation', label: '新开对话（不复用原对话）', checked: false },
                { key: 'syncToDescription', label: '同时追加到任务说明', checked: true },
                { key: 'appendRuleToAgents', label: '将这条要求写入项目 AGENTS.md', checked: false },
              ],
              confirmText: isPlanRevise ? '退回改方案' : '退回修改',
            });
            if (!dlg.confirmed || !dlg.value.trim()) return;
            const reason = dlg.value.trim();
            const wakeAgent = dlg.options.wakeAgent !== false;
            const forceNewConversation = Boolean(dlg.options.forceNewConversation);
            const syncToDescription = dlg.options.syncToDescription !== false;
            const appendRuleToAgents = Boolean(dlg.options.appendRuleToAgents);
            const wsPath = state.activeTask.workspacePath;
            const plan = wakeAgent
              ? resolveDispatchPlan(wsPath, forceNewConversation ? '' : state.activeTask.targetConversationId || '')
              : null;
            const res = await callUiAction('reject_review', {
              taskId,
              reason,
              wakeAgent,
              forceNewConversation,
              syncToDescription,
              appendRuleToAgents,
              targetConversationId:
                forceNewConversation && plan?.kind === 'project_session' ? plan.conversationId : undefined,
              skipQueue: Boolean(wakeAgent && plan?.kind === 'project_new'),
            });
            state.activeTask = res.task;
            if (wakeAgent && res.dispatchAction === 'host_new_conversation' && res.dispatchPrompt) {
              const apiCreated = await tryCreateProjectNewConversation(taskId, wsPath, res.dispatchPrompt);
              if (!apiCreated) {
                let ok = false;
                if (canHostCreateProjectConversation(wsPath)) {
                  ok = await launchBackgroundConversation(res.dispatchPrompt);
                }
                if (!ok) {
                  await fallbackProjectDispatchWhenHostUnavailable(taskId, wsPath, res.dispatchPrompt);
                }
              }
            }
            renderDetailModal(true);
            await refreshSnapshot(true);
            const ruleMsg = res.specSyncOutcome?.updated ? '，并已沉淀至 AGENTS.md' : '';
            showToast((wakeAgent ? '修改意见已发送并触发继续执行' : '已退回待处理并保存修改意见') + ruleMsg);
          } else if (e.target.id === 'btnRunCodeReview' || e.target.id === 'btnRunCodeReviewInline') {
            const btn = e.target;
            const prevText = btn.textContent;
            btn.disabled = true;
            btn.textContent = '派发复审中…';
            try {
              const wsPath = state.activeTask.workspacePath;
              const reviewMode = getEffectiveProjectPrefs(wsPath).autoCodeReviewMode || 'same_session_subagent';
              const lastExecConv = String(state.activeTask?.executions?.[0]?.conversationId || '').trim();
              const proj = getProjectMetaByWorkspace(wsPath);
              const canReuseExecSession =
                reviewMode === 'same_session_subagent' &&
                lastExecConv &&
                !lastExecConv.startsWith('conv-') &&
                (proj?.recentSessions || []).some((s) => s.id === lastExecConv);

              if (canReuseExecSession) {
                await callUiAction('dispatch_code_review', {
                  taskId,
                  targetConversationId: lastExecConv,
                });
                showToast(`已在原执行会话中委派 code-reviewer 复审：${taskId}`);
              } else {
                const plan = resolveDispatchPlan(wsPath, '');
                if (plan.kind === 'project_session') {
                  await callUiAction('dispatch_code_review', {
                    taskId,
                    targetConversationId: plan.conversationId,
                  });
                  showToast(`已在项目会话中派发 AI 复审：${taskId}`);
                } else if (plan.kind === 'dispatcher') {
                  await callUiAction('dispatch_code_review', {
                    taskId,
                    targetConversationId: DISPATCH_TARGET_DISPATCHER,
                  });
                  showToast(`已在 taskboard/dispatcher 派发独立 AI 复审：${taskId}`);
                } else if (canCreateProjectConversationViaApi(wsPath)) {
                  await callUiAction('dispatch_code_review', {
                    taskId,
                    targetConversationId: DISPATCH_TARGET_PROJECT_NEW,
                  });
                  showToast(`已在对应项目中新开 [复审] 会话：${taskId}`);
                } else {
                  const enq = await callUiAction('dispatch_code_review', { taskId, skipQueue: true });
                  let ok = false;
                  if (canHostCreateProjectConversation(wsPath)) {
                    ok = await launchBackgroundConversation(enq.dispatchPrompt);
                  }
                  if (ok) {
                    showToast(`已在对应项目中新开独立只读 AI 复审：${taskId}`);
                  } else {
                    const fb = await fallbackProjectDispatchWhenHostUnavailable(taskId, wsPath, enq.dispatchPrompt);
                    if (fb.launched) showToast(fb.toast || `已派发 AI 复审：${taskId}`);
                  }
                }
              }
            } catch (err) {
              showToast(err.message);
            } finally {
              btn.disabled = false;
              btn.textContent = prevText;
            }
          } else if (e.target.id === 'btnAppendReportLesson') {
            const lessonText = String(state.activeTask?.executions?.[0]?.report?.lessonsLearned || state.activeTask?.lessonsNote || '').trim();
            if (!lessonText) return showToast('当前没有可写入的经验内容');
            const btn = e.target;
            btn.disabled = true;
            try {
              const res = await callUiAction('append_spec_lesson', {
                workspacePath: state.activeTask.workspacePath,
                lessonText,
                taskId,
              });
              btn.textContent = '已写入 ✓';
              showToast(res?.updated ? '经验已写入项目 AGENTS.md' : 'AGENTS.md 中已包含该条经验');
            } catch (err) {
              btn.disabled = false;
              showToast(err.message);
            }
          } else if (e.target.id === 'btnCompleteMerge' || e.target.id === 'btnCompleteNoMerge') {
            const btn = e.target;
            const prevLabel = btn.textContent;
            const mergeWorktree = btn.id === 'btnCompleteMerge';
            btn.disabled = true;
            btn.textContent = mergeWorktree ? '正在合并…' : '处理中…';
            const doComplete = async (forceIncompleteChecklist = false) => {
              const res = await callUiAction('complete_task', {
                taskId,
                mergeWorktree,
                cleanupWorktree: true,
                appendLessonToAgents: false,
                lessonText: '',
                forceIncompleteChecklist,
              });
              state.activeTask = null;
              state.detailDirty = false;
              document.getElementById('detailBackdrop').classList.add('hidden');
              await refreshSnapshot(true);
              showToast(mergeWorktree ? '代码已合并，任务完成' : '任务已标记完成');
            };
            try {
              await doComplete(false);
            } catch (err) {
              if (String(err.message).includes('CHECKLIST_INCOMPLETE_CONFIRM_REQUIRED')) {
                if (
                  await uiConfirm(`${err.message}\n是否仍要直接完成？`, {
                    title: '验收清单尚未全部勾选',
                    confirmText: '仍要直接完成',
                  })
                ) {
                  try {
                    await doComplete(true);
                  } catch (err2) {
                    btn.disabled = false;
                    btn.textContent = prevLabel;
                    showToast(err2.message);
                  }
                } else {
                  btn.disabled = false;
                  btn.textContent = prevLabel;
                }
              } else {
                btn.disabled = false;
                btn.textContent = prevLabel;
                showToast(err.message);
              }
            }
          } else if (e.target.id === 'btnReloadDiff') {
            loadTaskDiff(taskId);
          } else if (e.target.id === 'btnToggleRawPatch') {
            state.diffShowRawPatch = !state.diffShowRawPatch;
            renderDetailModal(true);
          } else if (e.target.id === 'btnDiffShowAllFiles') {
            state.diffShowAllFiles = true;
            renderDetailModal(true);
          } else if (e.target.closest('[data-diff-file-toggle]')) {
            const fp = e.target.closest('[data-diff-file-toggle]').dataset.diffFileToggle;
            if (fp) {
              if (!state.diffExpandedFiles) state.diffExpandedFiles = new Set();
              if (state.diffExpandedFiles.has(fp)) state.diffExpandedFiles.delete(fp);
              else state.diffExpandedFiles.add(fp);
              renderDetailModal(true);
            }
          } else if (e.target.closest('[data-ready-key]')) {
            const requestKey = e.target.closest('[data-ready-key]').dataset.readyKey;
            const ifVersion = state.activeTask.version;
            const request = state.activeTask.acceptance?.requests?.find(r=>r.key===requestKey && r.state==='open');
            let decisionText;
            if (request?.type === 'decision') {
              decisionText = await uiPrompt(request.reason, '', {title:'记录你的决定',multiline:true,required:true,
                placeholder:'选择哪种方案，有什么限制？',hint:'答复会留在原任务中。仍需重新执行并验证。',confirmText:'保存决定'});
              if (!decisionText?.trim() || state.activeTask?.id !== taskId) return;
            }
            const res = await callUiAction('coordination_ready', { taskId, requestKey, ifVersion, decisionText });
            state.activeTask = res.task;
            renderDetailModal(true);
            await refreshSnapshot(true);
            showToast('已记录就绪，需重新执行并提交验证报告');
          } else if (e.target.id === 'btnAddCommentOnly' || e.target.id === 'btnAddCommentWake') {
            const body = document.getElementById('newCommentInput').value.trim();
            if (!body) return showToast('请输入留言内容');
            const wakeAgent = e.target.id === 'btnAddCommentWake';
            const syncToDescription = Boolean(document.getElementById('chkSyncDescOnComment')?.checked);
            const wsPath = state.activeTask.workspacePath;
            const plan = wakeAgent ? resolveDispatchPlan(wsPath, state.activeTask.targetConversationId || '') : null;
            const res = await callUiAction('add_comment', {
              taskId,
              body,
              wakeAgent,
              syncToDescription,
              targetConversationId: plan?.kind === 'project_session' ? plan.conversationId : undefined,
              skipQueue: Boolean(wakeAgent && plan?.kind === 'project_new'),
            });
            state.activeTask = res.task;
            if (wakeAgent && res.dispatchAction === 'host_new_conversation' && res.dispatchPrompt) {
              const apiCreated = await tryCreateProjectNewConversation(taskId, wsPath, res.dispatchPrompt);
              if (!apiCreated) {
                let ok = false;
                if (canHostCreateProjectConversation(wsPath)) {
                  ok = await launchBackgroundConversation(res.dispatchPrompt);
                }
                if (!ok) {
                  await fallbackProjectDispatchWhenHostUnavailable(taskId, wsPath, res.dispatchPrompt);
                }
              }
            }
            renderDetailModal(true);
            await refreshSnapshot(true);
            showToast(wakeAgent ? '留言已发送并触发继续执行' : '留言已保存');
          }
        } catch (err) {
          showToast(err.message);
        }
      });

      /* Unified In-App Prompt / Confirm Dialog Events */
      document.getElementById('appDialogBackdrop').addEventListener('click', (e) => {
        if (!activeAppDialog) return;
        if (
          e.target.id === 'appDialogBackdrop' ||
          e.target.closest('#closeAppDialogBtn') ||
          e.target.id === 'appDialogCancelBtn'
        ) {
          closeAppDialog({ confirmed: false, action: 'cancel', value: '', options: {} });
          return;
        }
        if (e.target.id === 'appDialogAltBtn') {
          closeAppDialog(readAppDialogPayload('alt'));
          return;
        }
        if (e.target.id === 'appDialogConfirmBtn') {
          const payload = readAppDialogPayload('confirm');
          if (activeAppDialog.mode === 'prompt' && activeAppDialog.required && !payload.value.trim()) {
            showToast('请输入内容后再提交');
            const field = activeAppDialog.multiline
              ? document.getElementById('appDialogTextarea')
              : document.getElementById('appDialogInput');
            field?.focus();
            return;
          }
          closeAppDialog(payload);
        }
      });

      document.getElementById('appDialogModal').addEventListener('keydown', (e) => {
        if (!activeAppDialog) return;
        if (e.key === 'Enter' && e.target.id === 'appDialogInput') {
          e.preventDefault();
          document.getElementById('appDialogConfirmBtn')?.click();
        } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && e.target.id === 'appDialogTextarea') {
          e.preventDefault();
          document.getElementById('appDialogConfirmBtn')?.click();
        }
      });

      /* Artifact Lightbox Events */
      document.getElementById('artifactLightboxBackdrop').addEventListener('click', async (e) => {
        if (e.target.id === 'artifactLightboxBackdrop' || e.target.closest('#closeLightboxBtn')) {
          document.getElementById('artifactLightboxBackdrop').classList.add('hidden');
          return;
        }
        if (e.target.closest('#lightboxPrevBtn')) {
          stepArtifactLightbox(-1);
          return;
        }
        if (e.target.closest('#lightboxNextBtn')) {
          stepArtifactLightbox(1);
          return;
        }
        if (e.target.id === 'lightboxZoomToggleBtn') {
          const body = document.getElementById('lightboxBody');
          if (body) {
            const isActual = body.classList.toggle('zoom-actual');
            e.target.textContent = isActual ? '适应窗口' : '1:1 原图';
          }
          return;
        }
        if (e.target.id === 'lightboxCopyPathBtn') {
          const txt = e.target.dataset.copyPath || '';
          if (txt) {
            try {
              await navigator.clipboard.writeText(txt);
              showToast('已复制截图路径');
            } catch {
              showToast(txt);
            }
          }
        }
      });

      /* Pin Workspace Modal Events */
      document.getElementById('pinWsBackdrop').addEventListener('click', async (e) => {
        if (
          e.target.id === 'pinWsBackdrop' ||
          e.target.closest('#closePinWsBtn') ||
          e.target.id === 'cancelPinWsBtn'
        ) {
          document.getElementById('pinWsBackdrop').classList.add('hidden');
          return;
        }
        if (e.target.id === 'confirmPinWsBtn') {
          const ws = document.getElementById('pinWsInput').value.trim();
          if (!ws) return showToast('请输入项目目录绝对路径');
          try {
            const res = await callUiAction('pin_workspace', { workspacePath: ws });
            state.projects = res.projects || [];
            state.selectedProject = ws;
            state.lastProjectOptionsSig = '';
            document.getElementById('pinWsBackdrop').classList.add('hidden');
            renderBoardOrSettings(false);
            showToast('已添加项目目录');
          } catch (err) {
            showToast(err.message);
          }
        }
      });

      /* Global Markdown Code Copy & Settings Copy Chip Fallback */
      document.addEventListener('click', async (e) => {
        if (e.target.closest('#detailModal')) return;
        const mdCopyBtn = e.target.closest('[data-md-copy-code]');
        if (mdCopyBtn) {
          e.stopPropagation();
          const codeEl = mdCopyBtn.closest('.md-code-block')?.querySelector('pre code');
          if (codeEl) {
            await copyText(codeEl.textContent || '', '代码');
            const prevLabel = mdCopyBtn.textContent;
            mdCopyBtn.textContent = '已复制 ✓';
            setTimeout(() => {
              mdCopyBtn.textContent = prevLabel;
            }, 1400);
          }
          return;
        }
        const mdTaskRefBtn = e.target.closest('.md-task-ref[data-open-task]');
        if (mdTaskRefBtn) {
          e.stopPropagation();
          const refId = mdTaskRefBtn.dataset.openTask;
          if (refId) openTaskModal(refId, 'overview');
          return;
        }
        const copyChip = e.target.closest('#settingsContent [data-copy-text]');
        if (copyChip) {
          e.stopPropagation();
          await copyText(copyChip.dataset.copyText || '', copyChip.dataset.copyLabel || '路径');
        }
      });

      bootstrap();

      /* =====================================================================
         v0.16 Filter Popover, Active Filter Strip, Catalog Studio & Project Config Events
         ===================================================================== */
      document.getElementById('filterPopoverBtn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        state.filterPopoverOpen = !state.filterPopoverOpen;
        renderHeader();
      });

      document.getElementById('resetFiltersBtn')?.addEventListener('click', () => {
        clearAllBoardFilters();
        state.sortBy = 'priority_updated';
        state.batchMode = false;
        state.selectedIds.clear();
        state.filterPopoverOpen = false;
        renderBoardOrSettings(false);
      });

      document.addEventListener('click', (e) => {
        if (!state.filterPopoverOpen) return;
        const wrap = document.getElementById('filterPopoverWrap');
        if (wrap && !wrap.contains(e.target)) {
          state.filterPopoverOpen = false;
          renderHeader();
        }
      });

      document.getElementById('activeFilterBar')?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-clear-single-filter]');
        if (!btn) return;
        const kind = btn.dataset.clearSingleFilter;
        if (kind === 'all') clearAllBoardFilters();
        else if (kind === 'module') state.moduleFilter = '';
        else if (kind === 'tag') state.tagFilter = '';
        else if (kind === 'priority') state.priorityFilter = '';
        else if (kind === 'human') state.humanOnly = false;
        else if (kind === 'search') {
          state.searchQuery = '';
          const sInp = document.getElementById('searchInput');
          if (sInp) sInp.value = '';
        }
        renderBoardOrSettings(false);
      });

      document.getElementById('openCatalogBtn')?.addEventListener('click', () => {
        state.filterPopoverOpen = false;
        renderHeader();
        openCatalogModal('templates');
      });

      document.getElementById('settingsOpenCatalogShortcut')?.addEventListener('click', () => {
        openCatalogModal('templates');
      });

      document.getElementById('createBackdrop')?.addEventListener('click', (e) => {
        if (e.target.closest('#composerOpenCatalogBtn')) {
          syncComposerDomInputs();
          openCatalogModal('templates');
        }
      });

      /* Floating Tag Color Picker Popover (Presets + Custom Color Wheel) */
      let activeTagColorPicker = null;

      function closeTagColorPopover() {
        const pop = document.getElementById('tagColorPopover');
        if (pop) pop.classList.add('hidden');
        document.querySelectorAll('.tag-color-trigger.is-open').forEach((el) => el.classList.remove('is-open'));
        activeTagColorPicker = null;
      }

      function applyTriggerVisualColor(triggerEl, colorValue) {
        if (!triggerEl) return;
        const c = tagColorAttrs(colorValue);
        triggerEl.className = `tag-color-trigger ${c.cls}${activeTagColorPicker?.triggerEl === triggerEl ? ' is-open' : ''}`;
        if (c.style) triggerEl.setAttribute('style', c.style);
        else triggerEl.removeAttribute('style');
        triggerEl.dataset.currentColor = c.value;
      }

      function openTagColorPopover(triggerEl, targetKey, currentColor) {
        const pop = document.getElementById('tagColorPopover');
        if (!pop || !triggerEl) return;
        if (activeTagColorPicker?.triggerEl === triggerEl && !pop.classList.contains('hidden')) {
          closeTagColorPopover();
          return;
        }
        closeTagColorPopover();
        const c = tagColorAttrs(currentColor);
        activeTagColorPicker = { triggerEl, targetKey, currentColor: c.value };
        triggerEl.classList.add('is-open');

        pop.innerHTML = `
          <div class="tag-color-pop-title">
            <span>选择颜色</span>
            <span class="mono-id" style="font-size:11px;">${esc(c.hex)}</span>
          </div>
          <div class="tag-swatch-grid">
            ${TAG_COLOR_OPTIONS.map(
              (opt) => `<button
                type="button"
                class="tag-swatch-btn dtag-${esc(opt.key)} ${c.value === opt.key ? 'active' : ''}"
                data-pop-preset-color="${esc(opt.key)}"
                title="${esc(opt.label)}"
                aria-label="${esc(opt.label)}"
              ></button>`
            ).join('')}
          </div>
          <div class="tag-color-custom-row">
            <input type="color" id="tagColorWheelInput" class="tag-color-wheel" value="${esc(c.hex)}" title="打开自定义选色盘" />
            <input type="text" id="tagColorHexInput" class="ag-input tag-color-hex-input" maxlength="7" value="${esc(c.hex)}" placeholder="#60a5fa" />
            <button type="button" class="btn btn-xs btn-primary" id="btnApplyCustomTagColor" style="height:30px;padding:0 10px;">应用</button>
          </div>
        `;
        pop.classList.remove('hidden');

        // Position near trigger without clipping outside viewport
        const rect = triggerEl.getBoundingClientRect();
        const popRect = pop.getBoundingClientRect();
        const margin = 10;
        let top = rect.bottom + 6;
        if (top + popRect.height > window.innerHeight - margin) {
          top = Math.max(margin, rect.top - popRect.height - 6);
        }
        let left = rect.left;
        if (left + popRect.width > window.innerWidth - margin) {
          left = Math.max(margin, window.innerWidth - popRect.width - margin);
        }
        pop.style.top = `${Math.round(top)}px`;
        pop.style.left = `${Math.round(left)}px`;
      }

      async function commitTagColorSelection(targetKey, nextColor, triggerEl) {
        const c = tagColorAttrs(nextColor);
        if (targetKey === '__NEW__') {
          state.newTagColor = c.value;
          applyTriggerVisualColor(triggerEl, c.value);
          closeTagColorPopover();
          return;
        }
        const row = triggerEl?.closest('[data-tag-row]');
        const oldName = row?.dataset.tagRow || targetKey;
        const nextName = row?.querySelector('[data-tag-rename-input]')?.value.trim() || oldName;
        if (!oldName || !nextName) return;
        if (row) row.dataset.tagColor = c.value;
        applyTriggerVisualColor(triggerEl, c.value);
        closeTagColorPopover();
        try {
          const res = await callUiAction('upsert_tag', { oldName, name: nextName, color: c.value });
          state.tagCatalog = res.tagCatalog || state.tagCatalog;
          if (Array.isArray(res.tasks)) state.tasks = res.tasks;
          if (res.overviewTasks) state.overviewTasks = res.overviewTasks;
          if (Array.isArray(res.templates)) state.templates = res.templates;
          state.lastTagFilterSig = '';
          renderBoardOrSettings(true);
          if (state.composer) renderCreateModal();
          const presetLabel = TAG_COLOR_OPTIONS.find((x) => x.key === c.value)?.label;
          showToast(`已更新标签「${nextName}」颜色${presetLabel ? `（${presetLabel}）` : `（${c.hex}）`}`);
        } catch (err) {
          renderCatalogModal();
          showToast(err.message);
        }
      }

      document.addEventListener('mousedown', (e) => {
        if (!activeTagColorPicker) return;
        if (e.target.closest('#tagColorPopover') || e.target.closest('[data-open-tag-color-picker]')) return;
        closeTagColorPopover();
      });

      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && activeTagColorPicker) {
          e.stopPropagation();
          closeTagColorPopover();
        }
      });

      document.getElementById('tagColorPopover')?.addEventListener('input', (e) => {
        if (!activeTagColorPicker) return;
        if (e.target.id === 'tagColorWheelInput') {
          const hex = e.target.value.toLowerCase();
          const hexInp = document.getElementById('tagColorHexInput');
          if (hexInp) hexInp.value = hex;
          applyTriggerVisualColor(activeTagColorPicker.triggerEl, hex);
        } else if (e.target.id === 'tagColorHexInput') {
          const raw = e.target.value.trim().toLowerCase();
          if (/^#[0-9a-f]{6}$/.test(raw)) {
            const wheel = document.getElementById('tagColorWheelInput');
            if (wheel) wheel.value = raw;
            applyTriggerVisualColor(activeTagColorPicker.triggerEl, raw);
          }
        }
      });

      document.getElementById('tagColorPopover')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target.id === 'tagColorHexInput') {
          e.preventDefault();
          document.getElementById('btnApplyCustomTagColor')?.click();
        }
      });

      document.getElementById('tagColorPopover')?.addEventListener('click', async (e) => {
        if (!activeTagColorPicker) return;
        const presetBtn = e.target.closest('[data-pop-preset-color]');
        if (presetBtn) {
          const { targetKey, triggerEl } = activeTagColorPicker;
          await commitTagColorSelection(targetKey, presetBtn.dataset.popPresetColor, triggerEl);
          return;
        }
        if (e.target.closest('#btnApplyCustomTagColor')) {
          const hexInp = document.getElementById('tagColorHexInput');
          const wheel = document.getElementById('tagColorWheelInput');
          const raw = (hexInp?.value || wheel?.value || '').trim().toLowerCase();
          if (!/^#[0-9a-f]{6}$/.test(raw)) {
            return showToast('请输入有效的 6 位十六进制颜色，例如 #60a5fa');
          }
          const { targetKey, triggerEl } = activeTagColorPicker;
          await commitTagColorSelection(targetKey, raw, triggerEl);
        }
      });

      /* Catalog Studio Modal Events (Templates + Tags) */
      document.getElementById('catalogBackdrop')?.addEventListener('input', (e) => {
        if (e.target.dataset?.tagRenameInput) {
          const row = e.target.closest('[data-tag-row]');
          const origName = e.target.dataset.tagRenameInput;
          const nextName = e.target.value.trim();
          const saveBtn = row?.querySelector('[data-tag-save]');
          if (saveBtn) {
            saveBtn.classList.toggle('hidden', !nextName || nextName === origName);
          }
        }
      });

      document.getElementById('catalogBackdrop')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target.id === 'newTagNameInput') {
          e.preventDefault();
          document.querySelector('#catalogModal #btnAddTagDef')?.click();
          return;
        }
        if (e.key === 'Enter' && e.target.dataset?.tagRenameInput) {
          e.preventDefault();
          e.target.closest('[data-tag-row]')?.querySelector('[data-tag-save]')?.click();
        }
      });

      document.getElementById('catalogBackdrop')?.addEventListener('click', async (e) => {
        if (e.target.id === 'catalogBackdrop' || e.target.closest('#closeCatalogBtn')) {
          closeTagColorPopover();
          closeCatalogModal();
          return;
        }
        const tabBtn = e.target.closest('button[data-catalog-tab]');
        if (tabBtn) {
          closeTagColorPopover();
          state.catalogTab = tabBtn.dataset.catalogTab;
          renderCatalogModal();
          return;
        }
        const colorTrigger = e.target.closest('[data-open-tag-color-picker]');
        if (colorTrigger) {
          e.stopPropagation();
          openTagColorPopover(
            colorTrigger,
            colorTrigger.dataset.openTagColorPicker,
            colorTrigger.dataset.currentColor || 'slate'
          );
          return;
        }
        if (e.target.id === 'btnNewCustomTpl') {
          openTemplateEditor(null, false);
          return;
        }
        const useNow = e.target.closest('[data-use-tpl-now]');
        if (useNow) {
          const tplId = useNow.dataset.useTplNow;
          closeCatalogModal();
          if (state.composer) {
            applyTemplateToComposer(tplId);
            renderCreateModal();
          } else {
            state.view = 'board';
            renderBoardOrSettings(true);
            openCreateModal(tplId);
          }
          return;
        }
        const cloneBtn = e.target.closest('[data-clone-tpl]');
        if (cloneBtn) {
          const src = state.templates.find((x) => x.id === cloneBtn.dataset.cloneTpl);
          if (src) openTemplateEditor(src, true);
          return;
        }
        const editBtn = e.target.closest('[data-edit-tpl]');
        if (editBtn) {
          const src = state.templates.find((x) => x.id === editBtn.dataset.editTpl);
          if (src) openTemplateEditor(src, false);
          return;
        }
        if (e.target.id === 'btnResetAllTemplates') {
          if (!(await uiConfirm('确认将所有已修改的默认模板恢复为初始内容吗？自定义新建的模板不受影响。', { title: '恢复全部默认模板', confirmText: '恢复默认' }))) {
            return;
          }
          try {
            const res = await callUiAction('reset_template', {});
            state.templates = res.templates;
            renderCatalogModal();
            if (state.composer) renderCreateModal();
            showToast('已恢复全部默认模板');
          } catch (err) {
            showToast(err.message);
          }
          return;
        }
        const resetTpl = e.target.closest('[data-reset-tpl]');
        if (resetTpl) {
          if (!(await uiConfirm('确认将该默认模板恢复为初始内容吗？', { title: '恢复默认模板', confirmText: '恢复默认' }))) {
            return;
          }
          try {
            const res = await callUiAction('reset_template', { templateId: resetTpl.dataset.resetTpl });
            state.templates = res.templates;
            renderCatalogModal();
            if (state.composer) renderCreateModal();
            showToast('已恢复默认模板');
          } catch (err) {
            showToast(err.message);
          }
          return;
        }
        const delTpl = e.target.closest('[data-del-tpl]');
        if (delTpl) {
          if (!(await uiConfirm('确认删除该自定义任务模板吗？', { title: '删除模板', confirmText: '删除', danger: true }))) {
            return;
          }
          const res = await callUiAction('delete_template', { templateId: delTpl.dataset.delTpl });
          state.templates = res.templates;
          renderCatalogModal();
          if (state.composer) renderCreateModal();
          showToast('模板已删除');
          return;
        }
        if (e.target.id === 'btnAddTagDef') {
          closeTagColorPopover();
          const nameInp = document.querySelector('#catalogModal #newTagNameInput');
          const trigger = document.querySelector('#catalogModal #newTagColorTrigger');
          const name = nameInp?.value.trim() || '';
          const color = trigger?.dataset.currentColor || state.newTagColor || 'blue';
          if (!name) return showToast('请输入新标签名称');
          try {
            const res = await callUiAction('upsert_tag', { name, color });
            state.tagCatalog = res.tagCatalog || state.tagCatalog;
            if (Array.isArray(res.tasks)) state.tasks = res.tasks;
            if (res.overviewTasks) state.overviewTasks = res.overviewTasks;
            state.lastTagFilterSig = '';
            renderCatalogModal();
            renderBoardOrSettings(true);
            if (state.composer) renderCreateModal();
            showToast(`已添加标签「${name}」`);
          } catch (err) {
            showToast(err.message);
          }
          return;
        }
        if (e.target.id === 'btnResetTagCatalog') {
          try {
            const res = await callUiAction('reset_tags', {});
            state.tagCatalog = res.tagCatalog || state.tagCatalog;
            state.lastTagFilterSig = '';
            renderCatalogModal();
            if (state.composer) renderCreateModal();
            showToast('已补齐默认预设标签');
          } catch (err) {
            showToast(err.message);
          }
          return;
        }
        const saveTagBtn = e.target.closest('[data-tag-save]');
        if (saveTagBtn) {
          const oldName = saveTagBtn.dataset.tagSave;
          const row = saveTagBtn.closest('[data-tag-row]');
          const nextName = row?.querySelector('[data-tag-rename-input]')?.value.trim() || '';
          const nextColor = row?.dataset.tagColor || 'slate';
          if (!nextName) return showToast('标签名称不能为空');
          try {
            const res = await callUiAction('upsert_tag', { oldName, name: nextName, color: nextColor });
            state.tagCatalog = res.tagCatalog || state.tagCatalog;
            if (Array.isArray(res.tasks)) state.tasks = res.tasks;
            if (res.overviewTasks) state.overviewTasks = res.overviewTasks;
            if (Array.isArray(res.templates)) state.templates = res.templates;
            if (state.tagFilter && state.tagFilter.toLowerCase() === oldName.toLowerCase()) {
              state.tagFilter = nextName;
            }
            state.lastTagFilterSig = '';
            renderCatalogModal();
            renderBoardOrSettings(true);
            if (state.composer) renderCreateModal();
            showToast(oldName === nextName ? `已保存标签「${nextName}」` : `已将标签「${oldName}」改名为「${nextName}」并同步所有任务`);
          } catch (err) {
            showToast(err.message);
          }
          return;
        }
        const delTagBtn = e.target.closest('[data-tag-delete]');
        if (delTagBtn) {
          const targetName = delTagBtn.dataset.tagDelete;
          const cnt = Number(delTagBtn.dataset.tagCount || 0);
          let removeFromTasks = false;
          if (cnt > 0) {
            const choice = await openAppDialog({
              mode: 'confirm',
              title: `删除标签「${targetName}」`,
              message: `有 ${cnt} 张任务卡片正在使用标签「${targetName}」。请选择删除范围：`,
              altText: '仅从预设库移除',
              confirmText: '同时从卡片移除',
              danger: true,
            });
            if (choice.action === 'cancel') return;
            removeFromTasks = choice.action === 'confirm';
          } else if (
            !(await uiConfirm(`确认删除预设标签「${targetName}」吗？`, {
              title: '删除预设标签',
              confirmText: '删除',
              danger: true,
            }))
          ) {
            return;
          }
          try {
            const res = await callUiAction('delete_tag', { name: targetName, removeFromTasks });
            state.tagCatalog = res.tagCatalog || state.tagCatalog;
            if (Array.isArray(res.tasks)) state.tasks = res.tasks;
            if (res.overviewTasks) state.overviewTasks = res.overviewTasks;
            if (Array.isArray(res.templates)) state.templates = res.templates;
            if (removeFromTasks && state.tagFilter && state.tagFilter.toLowerCase() === targetName.toLowerCase()) {
              state.tagFilter = '';
            }
            state.lastTagFilterSig = '';
            renderCatalogModal();
            if (state.composer) renderCreateModal();
            showToast(removeFromTasks ? `已删除标签「${targetName}」并从任务卡片移除` : `已从预设库删除标签「${targetName}」`);
          } catch (err) {
            showToast(err.message);
          }
        }
      });

      /* Settings: Custom Branch Prefix, Runtime Health & Project .taskboard.json Editor */
      document.getElementById('settingsContent').addEventListener('input', (e) => {
        if (e.target.id === 'prefBranchPrefixInput') {
          const chip = document.getElementById('branchFormatPreviewChip');
          if (chip) {
            chip.textContent = `示例分支：${formatBranchPreviewSample(state.preferences.branchPreset, e.target.value)}`;
          }
        }
      });

      document.getElementById('settingsContent').addEventListener('change', async (e) => {
        if (e.target.id === 'settingsProjectTargetSelect') {
          state.projectConfigWorkspace = e.target.value;
          await ensureProjectConfigLoaded(true);
          renderSettingsPane();
        }
      });

      document.getElementById('settingsContent').addEventListener('click', async (e) => {
        const jumpBtn = e.target.closest('[data-jump-settings-tab]');
        if (jumpBtn) {
          state.settingsTab = jumpBtn.dataset.jumpSettingsTab;
          if (state.selectedProject && state.selectedProject !== '__ALL__') {
            state.projectConfigWorkspace = state.selectedProject;
            if (state.settingsTab === 'review') {
              state.settingsScope = state.selectedProject;
            }
          }
          await ensureProjectConfigLoaded(false);
          renderSettingsPane();
          return;
        }

        if (e.target.id === 'btnSaveBranchPrefix') {
          const raw = document.getElementById('prefBranchPrefixInput')?.value || 'feat';
          try {
            const res = await callUiAction('save_preferences', { branchPrefix: raw });
            state.preferences = res.preferences;
            renderSettingsPane();
            showToast(`已保存自定义分支前缀：${state.preferences.branchPrefix}`);
          } catch (err) {
            showToast(err.message);
          }
          return;
        }

        if (e.target.id === 'btnRefreshRuntimeHealth') {
          await refreshRuntimeHealth(false);
          renderSettingsPane();
          return;
        }

        if (e.target.id === 'btnSettingsInitAgentsMd') {
          const ws = resolveSettingsTargetWorkspace();
          if (!ws) return;
          try {
            const res = await callUiAction('init_agents_md', { workspacePath: ws });
            if (Array.isArray(res.projects)) state.projects = res.projects;
            await ensureProjectConfigLoaded(true);
            renderSettingsPane();
            showToast('已在项目根目录生成 AGENTS.md 模板');
          } catch (err) {
            showToast(err.message);
          }
          return;
        }

        if (e.target.id === 'btnAddProjectGate') {
          syncProjectConfigDraftFromDom();
          if (!state.projectConfigDraft) return;
          if (state.projectConfigDraft.qualityGates.length >= 12) {
            return showToast('单个项目最多配置 12 条质量门禁');
          }
          const idx = state.projectConfigDraft.qualityGates.length + 1;
          state.projectConfigDraft.qualityGates.push({
            id: `gate-${idx}`,
            name: `检查项 ${idx}`,
            command: '',
            timeoutSec: 120,
            required: true,
            whenTags: '',
          });
          renderSettingsPane();
          return;
        }

        const presetGateBtn = e.target.closest('[data-add-preset-gate]');
        if (presetGateBtn) {
          syncProjectConfigDraftFromDom();
          if (!state.projectConfigDraft) return;
          const kind = presetGateBtn.dataset.addPresetGate;
          const preset =
            kind === 'typecheck'
              ? { id: 'typecheck', name: '类型静态检查', command: 'npx tsc --noEmit', timeoutSec: 120, required: true, whenTags: '' }
              : { id: 'unit-test', name: '单元测试套件', command: 'npm test', timeoutSec: 180, required: true, whenTags: '' };
          state.projectConfigDraft.qualityGates.push(preset);
          renderSettingsPane();
          return;
        }

        const rmGateBtn = e.target.closest('[data-remove-gate-idx]');
        if (rmGateBtn) {
          syncProjectConfigDraftFromDom();
          if (!state.projectConfigDraft) return;
          state.projectConfigDraft.qualityGates.splice(Number(rmGateBtn.dataset.removeGateIdx), 1);
          renderSettingsPane();
          return;
        }

        if (e.target.id === 'btnReloadProjectConfig') {
          await ensureProjectConfigLoaded(true);
          renderSettingsPane();
          return;
        }

        if (e.target.id === 'btnSaveProjectConfig') {
          syncProjectConfigDraftFromDom();
          const d = state.projectConfigDraft;
          if (!d?.workspacePath || d.workspacePath !== resolveSettingsTargetWorkspace()) return;
          try {
            const split = text => text.split(/[,，、;；]+/).map(t => t.trim()).filter(Boolean);
            const payload = {
              revision: d.revision,
              workspacePath: d.workspacePath,
              defaultIsolation: d.defaultIsolation || '',
              defaultTrack: d.defaultTrack || '',
              defaultDispatchTarget: d.defaultDispatchTarget || '',
              defaultConversationId: d.defaultConversationId || '',
              agentCompletePolicy: d.agentCompletePolicy || '',
              allowAgentMergeWorktree:
                d.allowAgentMergeWorktree === 'true'
                  ? true
                  : d.allowAgentMergeWorktree === 'false'
                    ? false
                    : null,
            };
            if (JSON.stringify(d.qualityGates) !== d.initial) payload.qualityGates = d.qualityGates;
            const prior = state.projectConfigInfo?.config?.acceptance;
            if (d.strict !== !!prior || (d.strict && (d.requiredGates !== prior.requiredGates.join(', ') ||
                d.strictTags !== prior.whenTags.join(', ')))) {
              payload.strictAcceptance = { enabled: d.strict, requiredGates: split(d.requiredGates), whenTags: split(d.strictTags) };
            }
            const res = await callUiAction('save_project_config', payload);
            if (d.workspacePath !== resolveSettingsTargetWorkspace()) return;
            state.projectConfigInfo = res.projectConfigInfo;
            initProjectConfigDraftFromInfo(state.projectConfigInfo);
            await refreshSnapshot(true);
            renderHeader();
            renderSettingsPane();
            showToast(
              state.projectConfigInfo?.exists
                ? '已保存项目配置到 .taskboard.json'
                : '当前无项目专属覆盖项，已恢复跟随全局设置'
            );
          } catch (err) {
            showToast(err.message);
          }
          return;
        }

        if (e.target.id === 'btnResetProjectConfig') {
          const ws = resolveSettingsTargetWorkspace();
          const draft = state.projectConfigDraft;
          if (!ws || draft?.workspacePath !== ws) return;
          if (
            !(await uiConfirm(
              '确认移除该项目根目录下的 .taskboard.json 吗？移除后该项目将完全跟随全局默认规则。',
              { title: '移除项目覆盖配置', confirmText: '确认移除', danger: true }
            ))
          ) {
            return;
          }
          try {
            if (ws !== resolveSettingsTargetWorkspace()) return;
            const res = await callUiAction('save_project_config', { workspacePath: ws, revision: draft.revision, resetAll: true });
            if (ws !== resolveSettingsTargetWorkspace()) return;
            state.projectConfigInfo = res.projectConfigInfo;
            initProjectConfigDraftFromInfo(state.projectConfigInfo);
            renderHeader();
            renderSettingsPane();
            showToast('已移除项目 .taskboard.json，恢复跟随全局默认');
          } catch (err) {
            showToast(err.message);
          }
        }
      });

