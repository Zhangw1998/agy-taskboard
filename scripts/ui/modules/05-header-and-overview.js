      /* =====================================================================
         Header, Filter Popover, Active Filter Strip & Scroll-Preserving Render
         ===================================================================== */
      function isEditingFormControl() {
        const active = document.activeElement;
        if (!active) return false;
        const tag = active.tagName;
        if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return false;
        if (active.id === 'searchInput') return false;
        return Boolean(
          active.closest('#settingsView') ||
          active.closest('#triageView') ||
          active.closest('#triageWritebackModal') ||
          active.closest('#connEditorModal') ||
          active.closest('#catalogModal') ||
          active.closest('#detailModal') ||
          active.closest('#createModal') ||
          active.closest('#tplEditorModal') ||
          active.closest('dialog[open]')
        );
      }

      function getActiveFilterSummaryItems() {
        const items = [];
        if (state.moduleFilter) {
          items.push({
            key: 'module',
            label: `模块：${state.moduleFilter === '__UNASSIGNED__' ? '未分组' : state.moduleFilter}`,
          });
        }
        if (state.tagFilter) {
          items.push({ key: 'tag', label: `标签：${state.tagFilter}` });
        }
        if (state.priorityFilter) {
          const map = { urgent: '紧急', normal: '普通', low: '低优' };
          items.push({ key: 'priority', label: `优先级：${map[state.priorityFilter] || state.priorityFilter}` });
        }
        if (state.humanOnly) {
          items.push({ key: 'human', label: '仅看需人工协助' });
        }
        if (state.searchQuery.trim()) {
          items.push({ key: 'search', label: `搜索：“${state.searchQuery.trim()}”` });
        }
        return items;
      }

      function clearAllBoardFilters() {
        state.moduleFilter = '';
        state.tagFilter = '';
        state.priorityFilter = '';
        state.searchQuery = '';
        state.humanOnly = false;
        const sInp = document.getElementById('searchInput');
        if (sInp) sInp.value = '';
      }

      function updateLiveDotVisual(pulseNow = false) {
        const dot = document.getElementById('liveSyncDot');
        const btn = document.getElementById('refreshBtn');
        if (!dot || !btn) return;
        const enabled = state.preferences?.autoRefreshBoard !== false;
        dot.classList.toggle('paused', !enabled);
        btn.title = enabled
          ? '实时同步已开启：对话中创建或更新任务后自动显示（点击立即同步）'
          : '自动同步已关闭（点击手动刷新）';
        if (pulseNow && enabled) {
          dot.classList.add('pulsing');
          setTimeout(() => dot.classList.remove('pulsing'), 550);
        }
      }

      function renderHeader() {
        const inSettings = state.view === 'settings';
        document.getElementById('headerBoardControls').classList.toggle('hidden', inSettings);
        document.getElementById('headerSettingsControls').classList.toggle('hidden', !inSettings);
        document.getElementById('headerRightControls').classList.toggle('hidden', inSettings);

        const appShell = document.getElementById('appShell');
        if (appShell) {
          appShell.classList.toggle('compact-cards', Boolean(state.preferences?.compactMode));
        }

        const updBtn = document.getElementById('topbarUpdateBtn');
        if (updBtn) {
          const hasUpd = Boolean(state.updateStatus?.hasUpdate);
          updBtn.classList.toggle('hidden', !hasUpd);
          if (hasUpd) {
            const ver = state.updateStatus?.latestVersion ? `v${state.updateStatus.latestVersion}` : '新版本';
            updBtn.textContent = `↑ ${ver}`;
          }
        }

        const projNavBadge = document.getElementById('settingsNavProjectBadge');
        if (projNavBadge) {
          const hasProjOverride = Boolean(
            state.projectConfigInfo?.exists && !state.projectConfigInfo?.parseError
          );
          projNavBadge.classList.toggle('hidden', !hasProjOverride);
        }
        if (typeof updateTriageBadges === 'function') {
          updateTriageBadges();
        }
        const inTriage = !inSettings && state.layout === 'triage';
        document.querySelector('.search-wrap')?.classList.toggle('hidden', inTriage);
        document.getElementById('filterPopoverWrap')?.classList.toggle('hidden', inTriage);
        const topTriageSyncBtn = document.getElementById('topbarTriageSyncBtn');
        if (topTriageSyncBtn) {
          topTriageSyncBtn.classList.toggle('hidden', !inTriage);
          topTriageSyncBtn.disabled = Boolean(state.triage?.syncing);
          topTriageSyncBtn.textContent = state.triage?.syncing ? '同步中…' : '↻ 同步工单';
        }

        const sel = document.getElementById('projectSelect');
        const validPaths = new Set(state.projects.map((p) => p.path));
        if (state.selectedProject !== '__ALL__' && !validPaths.has(state.selectedProject)) {
          state.selectedProject = state.projects.length === 1 ? state.projects[0].path : '__ALL__';
        }

        const nextSig = `${state.selectedProject}|${state.projects.map((p) => `${p.path}:${p.name}`).join(',')}`;
        if (nextSig !== state.lastProjectOptionsSig && document.activeElement !== sel) {
          state.lastProjectOptionsSig = nextSig;
          let html = `<option value="__ALL__">全部项目 (${state.projects.length})</option>`;
          for (const p of state.projects) {
            const selected = p.path === state.selectedProject ? 'selected' : '';
            html += `<option value="${esc(p.path)}" ${selected}>${esc(p.name)}</option>`;
          }
          html += `<option value="__ADD_CUSTOM__">+ 手动添加项目目录…</option>`;
          sel.innerHTML = html;
          if (state.selectedProject === '__ALL__') sel.value = '__ALL__';
        }

        const prioSel = document.getElementById('priorityFilterSelect');
        if (prioSel && document.activeElement !== prioSel) {
          prioSel.value = state.priorityFilter;
        }

        const modSel = document.getElementById('moduleFilterSelect');
        if (modSel) {
          const scopedTasks = getProjectScopedTasks();
          const scopedFeatures = state.layout === 'overview' ? state.features.filter(f =>
            state.selectedProject === '__ALL__' || f.workspacePath === state.selectedProject) : [];
          const groups = new Map();
          const count = (rows, type) => {
            for (const row of rows) {
              const name = (row.module || '').trim();
              const key = name.toLowerCase();
              if (!groups.has(key)) groups.set(key, { name, tasks: 0, features: 0 });
              groups.get(key)[type]++;
            }
          };
          count(scopedTasks, 'tasks');
          count(scopedFeatures, 'features');
          const entries = [...groups.values()].sort((a, b) =>
            Number(!a.name) - Number(!b.name) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
          const label = (tasks, features) => scopedFeatures.length ? tasks + ' 任务 · ' + features + ' 功能' : String(tasks);
          const modSig = JSON.stringify([state.selectedProject, state.moduleFilter, entries]);
          if (modSig !== state.lastModuleFilterSig && document.activeElement !== modSel) {
            state.lastModuleFilterSig = modSig;
            modSel.innerHTML = '<option value="">全部模块 (' + label(scopedTasks.length, scopedFeatures.length) + ')</option>' +
              entries.map(m => selectOptionHtml(m.name || '__UNASSIGNED__',
                (m.name || '未分组') + ' (' + label(m.tasks, m.features) + ')', state.moduleFilter)).join('');
            modSel.value = state.moduleFilter;
          }
        }

        const tagSel = document.getElementById('tagFilterSelect');
        if (tagSel) {
          const allTagNames = [];
          const seenTagKeys = new Set();
          for (const item of state.tagCatalog || []) {
            const k = item.name.toLowerCase();
            if (!seenTagKeys.has(k)) {
              seenTagKeys.add(k);
              allTagNames.push(item.name);
            }
          }
          for (const t of currentRows() || []) {
            for (const tag of t.tags || []) {
              const k = tag.toLowerCase();
              if (!seenTagKeys.has(k)) {
                seenTagKeys.add(k);
                allTagNames.push(tag);
              }
            }
          }
          const tagSig = `${state.tagFilter}|${allTagNames.join(',')}`;
          if (tagSig !== state.lastTagFilterSig && document.activeElement !== tagSel) {
            state.lastTagFilterSig = tagSig;
            tagSel.innerHTML =
              `<option value="">全部标签</option>` +
              allTagNames
                .map((n) => `<option value="${esc(n)}" ${state.tagFilter.toLowerCase() === n.toLowerCase() ? 'selected' : ''}>${esc(n)}</option>`)
                .join('');
            tagSel.value = state.tagFilter;
          }
        }

        const sortSel = document.getElementById('sortSelect');
        if (sortSel && document.activeElement !== sortSel) {
          sortSel.value = state.sortBy || 'priority_updated';
        }

        document.getElementById('humanFilterBtn').classList.toggle('active-warn', state.humanOnly);
        document.getElementById('batchModeBtn').classList.toggle('active', state.batchMode);
        document.querySelectorAll('#layoutSegmented button').forEach((btn) => {
          btn.classList.toggle('active', btn.dataset.layout === state.layout);
        });

        // Filter Popover Trigger & Active Filter Summary Strip
        const popEl = document.getElementById('filterPopover');
        const popBtn = document.getElementById('filterPopoverBtn');
        const badgeEl = document.getElementById('filterActiveCountBadge');
        const filterItems = getActiveFilterSummaryItems();
        const nonSearchCount =
          (state.moduleFilter ? 1 : 0) +
          (state.tagFilter ? 1 : 0) +
          (state.priorityFilter ? 1 : 0) +
          (state.humanOnly ? 1 : 0) +
          (state.batchMode ? 1 : 0) +
          (state.sortBy && state.sortBy !== 'priority_updated' ? 1 : 0);

        if (popEl) {
          popEl.classList.toggle('hidden', inSettings || !state.filterPopoverOpen);
        }
        if (popBtn) {
          popBtn.classList.toggle('has-active', nonSearchCount > 0 || state.filterPopoverOpen);
        }
        if (badgeEl) {
          badgeEl.classList.toggle('hidden', nonSearchCount === 0);
          badgeEl.textContent = String(nonSearchCount);
        }

        const stripEl = document.getElementById('activeFilterBar');
        if (stripEl) {
          if (!inSettings && filterItems.length > 0) {
            stripEl.classList.remove('hidden');
            stripEl.innerHTML = `
              <div class="active-filter-chips">
                <span style="color:var(--ag-text-tertiary);font-weight:550;">当前筛选：</span>
                ${filterItems
                  .map(
                    (it) => `
                  <span class="active-filter-chip">
                    <span>${esc(it.label)}</span>
                    <button type="button" data-clear-single-filter="${esc(it.key)}" title="移除此筛选">✕</button>
                  </span>`
                  )
                  .join('')}
              </div>
              <button type="button" class="btn btn-xs btn-ghost-link" data-clear-single-filter="all">清除全部筛选</button>
            `;
          } else {
            stripEl.classList.add('hidden');
            stripEl.innerHTML = '';
          }
        }

        updateLiveDotVisual();

        const batchBar = document.getElementById('batchBar');
        if (!inSettings && state.batchMode) {
          batchBar.classList.remove('hidden');
          document.getElementById('batchCountLabel').textContent = `已选择 ${state.selectedIds.size} 项任务`;
        } else {
          batchBar.classList.add('hidden');
        }
      }

      function captureOverviewScrollState() {
        const overviewEl = document.getElementById('overviewView');
        if (!overviewEl || overviewEl.classList?.contains('hidden') || typeof overviewEl.querySelector !== 'function') {
          return null;
        }
        const stageEl = overviewEl.querySelector('.ov-stage');
        const featureStackEl = overviewEl.querySelector('#featureList');
        const panelScrolls = [];
        overviewEl.querySelectorAll('.ov-panel-scroll').forEach((el, idx) => {
          panelScrolls.push([idx, el.scrollTop]);
        });
        const queueCatEl = overviewEl.querySelector('.ov-categories');
        const queueResEl = overviewEl.querySelector('.ov-results');
        return {
          containerScrollTop: overviewEl.scrollTop || 0,
          stageScrollTop: stageEl ? stageEl.scrollTop : 0,
          featureStackScrollTop: featureStackEl ? featureStackEl.scrollTop : 0,
          queueCatScrollTop: queueCatEl ? queueCatEl.scrollTop : 0,
          queueResScrollTop: queueResEl ? queueResEl.scrollTop : 0,
          panelScrolls,
        };
      }

      function restoreOverviewScrollState(saved) {
        if (!saved) return;
        const overviewEl = document.getElementById('overviewView');
        if (!overviewEl || typeof overviewEl.querySelector !== 'function') return;
        overviewEl.scrollTop = saved.containerScrollTop || 0;
        const stageEl = overviewEl.querySelector('.ov-stage');
        if (stageEl) stageEl.scrollTop = saved.stageScrollTop || 0;
        const featureStackEl = overviewEl.querySelector('#featureList');
        if (featureStackEl) featureStackEl.scrollTop = saved.featureStackScrollTop || 0;
        const queueCatEl = overviewEl.querySelector('.ov-categories');
        if (queueCatEl) queueCatEl.scrollTop = saved.queueCatScrollTop || 0;
        const queueResEl = overviewEl.querySelector('.ov-results');
        if (queueResEl) queueResEl.scrollTop = saved.queueResScrollTop || 0;
        if (Array.isArray(saved.panelScrolls)) {
          const panels = overviewEl.querySelectorAll('.ov-panel-scroll');
          for (const [idx, st] of saved.panelScrolls) {
            if (panels[idx]) panels[idx].scrollTop = st;
          }
        }
      }

      function captureBoardScrollPositions() {
        const kanbanEl = document.getElementById('kanbanView');
        const listEl = document.getElementById('listView');
        const colScrolls = new Map();
        if (kanbanEl) {
          kanbanEl.querySelectorAll('.col-cards[data-col-key]').forEach((el) => {
            colScrolls.set(el.dataset.colKey, el.scrollTop);
          });
        }
        return {
          boardScrollLeft: kanbanEl ? kanbanEl.scrollLeft : 0,
          listScrollTop: listEl ? listEl.scrollTop : 0,
          colScrolls,
          overviewScroll: captureOverviewScrollState(),
        };
      }

      function restoreBoardScrollPositions(saved) {
        if (!saved) return;
        const kanbanEl = document.getElementById('kanbanView');
        const listEl = document.getElementById('listView');
        if (kanbanEl) {
          kanbanEl.scrollLeft = saved.boardScrollLeft;
          kanbanEl.querySelectorAll('.col-cards[data-col-key]').forEach((el) => {
            const st = saved.colScrolls.get(el.dataset.colKey);
            if (st !== undefined) el.scrollTop = st;
          });
        }
        if (listEl) {
          listEl.scrollTop = saved.listScrollTop;
        }
        if (saved.overviewScroll) {
          restoreOverviewScrollState(saved.overviewScroll);
        }
      }

      function renderBoardOrSettings(preserveScroll = false) {
        const savedScroll = preserveScroll ? captureBoardScrollPositions() : null;
        renderHeader();
        const overviewEl = document.getElementById('overviewView');
        const kanbanEl = document.getElementById('kanbanView');
        const listEl = document.getElementById('listView');
        const triageEl = document.getElementById('triageView');
        const settingsEl = document.getElementById('settingsView');
        const collapsedStripEl = document.getElementById('collapsedStrip');

        if (state.view === 'settings') {
          overviewEl.classList.add('hidden');
          kanbanEl.classList.add('hidden');
          listEl.classList.add('hidden');
          triageEl?.classList.add('hidden');
          collapsedStripEl.classList.add('hidden');
          settingsEl.classList.remove('hidden');
          if (!preserveScroll) {
            renderSettingsPane();
          }
          return;
        }

        settingsEl.classList.add('hidden');
        const filtered = getFilteredTasks();

        if (state.layout === 'triage') {
          overviewEl.classList.add('hidden');
          kanbanEl.classList.add('hidden');
          listEl.classList.add('hidden');
          collapsedStripEl.classList.add('hidden');
          document.getElementById('activeFilterBar')?.classList.add('hidden');
          document.getElementById('batchBar')?.classList.add('hidden');
          triageEl?.classList.remove('hidden');
          if (typeof ensureTriageLoaded === 'function') ensureTriageLoaded();
        } else if (state.layout === 'overview') {
          kanbanEl.classList.add('hidden');
          listEl.classList.add('hidden');
          triageEl?.classList.add('hidden');
          collapsedStripEl.classList.add('hidden');
          overviewEl.classList.remove('hidden');
          loadFeatureList();
          renderOverviewView(filtered);
        } else if (state.layout === 'list') {
          overviewEl.classList.add('hidden');
          kanbanEl.classList.add('hidden');
          triageEl?.classList.add('hidden');
          collapsedStripEl.classList.add('hidden');
          listEl.classList.remove('hidden');
          renderListView(filtered);
        } else {
          overviewEl.classList.add('hidden');
          listEl.classList.add('hidden');
          triageEl?.classList.add('hidden');
          kanbanEl.classList.remove('hidden');
          renderKanbanView(filtered);
        }

        if (savedScroll) {
          restoreBoardScrollPositions(savedScroll);
        }
      }

      /* =====================================================================
         Overview Dashboard View (Global KPIs + Module Progress Cards)
         ===================================================================== */
      const featureLabels = {
        unavailable: '已确认不可用', blocked: '缺少外部条件', pending: '待验证',
        planned: '尚未开发', available: '已验证可用',
      };
      const featureDialog = document.getElementById('featureDialog');
      const featureScope = { status: '', page: 0, query: '', stage: '' };
      let featureScan = null;
      const selectOptionHtml = (value, label, selected) =>
        `<option value="${esc(value)}" ${selected === value ? 'selected' : ''}>${esc(label)}</option>`;

      const inventoryDialog = document.getElementById('inventoryDialog');
      const inventoryLabels = {
        unregistered: '未登记', unverified: '待核实可用性', attention: '待协调线索', issue: '异常线索',
        mock: '仅匹配模拟代码', noMatch: '未匹配源码', noTask: '未匹配任务',
      };
      const gapLabels = {
        coordinate: '需协调', continue: '继续原卡', review: '核对已有任务', evidence: '核对验收记录',
        fix: '修复', build: '开发', mock: '核查模拟实现', inspect: '核查实现', verify: '补充验证', clear: '已验证',
      };
      const draftDialog = document.getElementById('inventoryDraft');
      function reviewInventoryTask(item, project, saved) {
        const { draft, token } = item.gap;
        draftDialog.innerHTML = `<form class="ft-form">
          <div class="ft-head"><strong>审阅任务建议</strong>
            <button type="button" class="btn btn-xs btn-outline" id="draftCancel">取消</button></div>
          <div class="ft-muted">${esc(project)}${item.module ? ' · ' + esc(item.module) : ''}</div>
          <label>任务标题<input name="title" required maxlength="200" class="ag-input" value="${esc(draft.title)}"></label>
          <label>任务说明<textarea name="description" required maxlength="12000" rows="8" class="ag-input">${esc(draft.description)}</textarea></label>
          <label>验收要求（每行一项，最多 4 项）<textarea name="checklist" required rows="4" class="ag-input">${esc(draft.checklist.join('\n'))}</textarea></label>
          <div class="ft-muted">请核对任务范围、代码线索和验收要求。确认后只创建一张待处理卡，保留盘点来源，不启动执行也不改动功能结论。</div>
          <div role="alert"></div>
          <button type="submit" class="btn btn-primary">确认创建任务</button>
        </form>`;
        const form = draftDialog.querySelector('form');
        const submit = form.querySelector('[type="submit"]');
        const cancel = form.querySelector('#draftCancel');
        cancel.onclick = () => draftDialog.close();
        draftDialog.oncancel = e => { if (submit.disabled) e.preventDefault(); };
        form.onsubmit = async event => {
          event.preventDefault();
          if (submit.disabled) return;
          const data = Object.fromEntries(new FormData(form));
          const checklist = data.checklist.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
          submit.disabled = cancel.disabled = true;
          try {
            const result = await callUiAction('create_inventory_task', {
              ...data, checklist, workspacePath: project, token, confirmed: true,
            });
            draftDialog.close();
            await saved(result.id);
          } catch (error) {
            form.querySelector('[role="alert"]').textContent = error.message;
          } finally { submit.disabled = cancel.disabled = false; }
        };
        draftDialog.showModal();
      }
      function openInventory() {
        const selected = featureProject();
        inventoryDialog.innerHTML = `<div class="ft-form">
          <div class="ft-head"><strong>盘点功能</strong>
            <button type="button" class="btn btn-xs btn-outline" id="inventoryClose">关闭</button></div>
          <div class="inv-controls">
            <select class="ag-select" aria-label="盘点项目" id="invProject"><option value="">选择项目</option>
              ${state.projects.map(p => selectOptionHtml(p.path, p.name, selected)).join('')}</select>
            <button type="button" class="btn btn-primary" id="invScan">开始盘点</button>
          </div>
          <div class="ft-muted">只读核对需求、原型清单、接口文档、源码和未归档任务。匹配结果供人工复核，无法证明功能可用或缺失。</div>
          <div id="invSummary" role="status"></div>
          <div id="invPending"></div>
          <div id="invUnmatched"></div>
          <div class="inv-controls" id="invFilters" hidden>
            <select class="ag-select" aria-label="盘点模块" id="invModule"></select>
            <select class="ag-select" aria-label="推进建议" id="invGap"></select>
            <select class="ag-select" aria-label="盘点分类" id="invFlag"></select>
          </div>
          <div id="invList"></div>
        </div>`;
        const el = id => inventoryDialog.querySelector('#' + id);
        const project = el('invProject'), scan = el('invScan'), mod = el('invModule'), flag = el('invFlag');
        const summary = el('invSummary'), filters = el('invFilters'), list = el('invList');
        const gap = el('invGap'), pending = el('invPending');
        const taskLine = t => `<div class="inv-task"><button type="button" class="btn btn-xs btn-outline"
          data-inv-task="${esc(t.id)}">${esc(t.id)}</button> ${esc(t.title)}
          <div class="ft-muted">${esc(t.hint)}</div></div>`;
        let rows = [], page = 0;
        const render = () => {
          const group = rows.filter(r => !mod.value || r.module === mod.value);
          const choice = gap.value;
          const accepts = (r,k) => !k || (k === 'draft' ? !!r.gap.draft : r.gap.kind === k);
          gap.innerHTML = Object.entries({'':'全部建议', draft:'可审阅草稿', ...gapLabels}).map(([id,label]) =>
            selectOptionHtml(id, label + ' (' + group.filter(r => accepts(r,id)).length + ')', choice)).join('');
          const subset = group.filter(r => accepts(r, gap.value));
          const selectedFlag = flag.value;
          flag.innerHTML = selectOptionHtml('', '全部候选 (' + subset.length + ')', selectedFlag) +
            Object.entries(inventoryLabels).map(([id,label]) =>
              selectOptionHtml(id, label + ' (' + subset.filter(r => r.flags.includes(id)).length + ')', selectedFlag)).join('');
          const visible = subset.filter(r => !flag.value || r.flags.includes(flag.value));
          const pages = Math.max(1, Math.ceil(visible.length / 5));
          list.innerHTML = visible.slice(page * 5, page * 5 + 5).map(r => {
            const info = [
              ['依据', r.refs], ['原型 (' + r.frameCount + ')', r.frames], ['源码', r.sourceFiles],
              ['模拟代码', r.mockFiles], ['相关测试文件', r.testFiles], ['接口文档', r.apiFiles], ['相关任务', r.taskIds], ['需协调', r.attentionIds],
            ].filter(([,values]) => values.length);
            const labels = [r.status && featureLabels[r.status], ...r.flags.filter(k => k !== 'unverified' || !r.status).map(k => inventoryLabels[k])].filter(Boolean);
            return `<div class="inv-row">
              <details><summary>${esc([r.module,r.savedName || r.name].filter(Boolean).join(' · '))}</summary>
                ${(r.gap.related || []).map(taskLine).join('')}
                ${info.map(([k,v]) => `<p>${esc(k)} · ${esc(v.join('、'))}</p>`).join('')}</details>
              <div class="inv-actions">
              ${r.gap.draft ? `<button class="btn btn-xs btn-primary" data-draft="${rows.indexOf(r)}">审阅建议</button>` : ''}
              <button class="btn btn-xs btn-outline" data-candidate="${rows.indexOf(r)}">${r.featureId ? '查看功能' : '核对登记'}</button></div>
              <div class="inv-next"><b>${esc(gapLabels[r.gap.kind])}</b>${esc(r.gap.reason)}</div>
              <small>${esc(labels.join(' · '))}</small>
            </div>`;
          }).join('') || '<div class="ft-empty">此分类没有匹配项</div>';
          if (pages > 1) list.innerHTML += `<div class="ov-pager">
            <button class="btn btn-xs btn-outline" data-inv-page="${page-1}" ${page ? '' : 'disabled'}>上一页</button>
            ${page+1} / ${pages}<button class="btn btn-xs btn-outline" data-inv-page="${page+1}" ${page+1===pages ? 'disabled' : ''}>下一页</button></div>`;
        };
        el('inventoryClose').onclick = () => inventoryDialog.close();
        mod.onchange = gap.onchange = flag.onchange = () => { page = 0; render(); };
        project.onchange = () => {
          rows = []; pending.innerHTML = ''; list.innerHTML = ''; el('invUnmatched').innerHTML = ''; filters.hidden = true;
          summary.textContent = project.value ? '' : '请先选择要盘点的项目。';
          scan.disabled = !project.value;
        };
        scan.onclick = async () => {
          project.disabled = scan.disabled = true;
          pending.innerHTML = '';
          el('invUnmatched').innerHTML = '';
          summary.textContent = '正在读取项目资料…';
          filters.hidden = true;
          list.innerHTML = '';
          try {
            const report = await callUiAction('inventory', { workspacePath: project.value });
            if (featureProject() === project.value) {
              featureScan = { workspacePath: project.value, digest: state.lastDigest, report };
              refreshFeaturePanel();
            }
            const s = report.stats;
            rows = report.rows;
            const tasks = report.outstanding;
            if (tasks.length) pending.innerHTML = `<details><summary>项目未完成任务 ${tasks.length} · 需协调或确认 ${tasks.filter(t => t.attention).length}</summary>
              ${tasks.map(taskLine).join('')}</details>`;
            summary.textContent = `${rows.length} 项候选 · ${rows.filter(r => r.gap.draft).length} 份草稿 · ${s.documents} 份文档 · ${s.sourceFiles} 个源码文件 · ${s.apiDocuments} 份接口文档 · ${s.tasks} 张任务卡 · ${s.screens} 个原型条目（${s.unmatchedScreens} 个未关联）` +
              (s.truncated || s.skipped ? ` · 部分扫描，跳过 ${s.skipped} 个文件或目录` : '') +
              (rows.length ? '。展开名称可查看匹配样例。' : '。没有识别到候选。可在需求文档使用「## 功能清单」和列表。');
            if (report.unmatched.length) {
              el('invUnmatched').innerHTML = `<details><summary>未关联原型（${report.unmatched.length}）</summary>
                ${report.unmatched.map(f => `<p>${esc([f.module, f.name, f.ref].filter(Boolean).join(' · '))}</p>`).join('')}</details>`;
            }
            if (!rows.length) return;
            filters.hidden = false;
            mod.innerHTML = '<option value="">全部模块</option>' + [...new Set(rows.map(r => r.module).filter(Boolean))].sort()
              .map(m => selectOptionHtml(m, m, '')).join('');
            gap.innerHTML = flag.innerHTML = '';
            page = 0;
            render();
          } catch (e) {
            summary.textContent = e.message;
          } finally { project.disabled = scan.disabled = false; }
        };
        pending.onclick = list.onclick = e => {
          const button = e.target.closest('button');
          if (!button) return;
          if (button.dataset.invTask) {
            inventoryDialog.close();
            return openTaskModal(button.dataset.invTask);
          }
          if (button.dataset.draft !== undefined) {
            const item = rows[Number(button.dataset.draft)];
            return reviewInventoryTask(item, project.value, async id => {
              const reload = scan.onclick();
              await Promise.all([refreshSnapshot(true), reload]);
              summary.textContent = '已创建 ' + id + '，待处理。' + summary.textContent;
              inventoryDialog.scrollTop = 0;
            });
          }
          if (button.dataset.invPage !== undefined) {
            page = Number(button.dataset.invPage);
            render();
            inventoryDialog.scrollTop = 0;
            return;
          }
          const item = rows[Number(button.dataset.candidate)];
          if (!item) return;
          if (item.featureId && !state.features.some(f => f.id === item.featureId)) {
            summary.textContent = '功能已变化，请关闭盘点并刷新总览。';
            return;
          }
          editFeature(item.featureId || '', null, { ...item, workspacePath: project.value, saved: () => scan.click() });
        };
        project.onchange();
        inventoryDialog.showModal();
        if (project.value) scan.click();
      }

      function featureProject() {
        if (state.selectedProject !== '__ALL__') return state.selectedProject;
        const workspaces = new Set([...currentRows(), ...state.features].map(t => t.workspacePath).filter(Boolean));
        return workspaces.size === 1 ? [...workspaces][0] : '';
      }

      function refreshFeaturePanel() {
        if (state.layout !== 'overview' || state.view === 'settings') return;
        const panel = document.getElementById('featureList');
        if (panel) panel.outerHTML = renderFeatures();
        const cnt = document.getElementById('ovSecPlanCount');
        if (cnt) cnt.textContent = String(scopedFeatures().length);
        const queue = document.getElementById('overviewTaskQueue');
        if (queue && typeof getFilteredTasks === 'function') queue.outerHTML = renderOverviewQueue(getFilteredTasks());
      }

      async function loadFeatureList(force = false) {
        const workspacePath = featureProject();
        if (!workspacePath) { featureScan = null; return; }
        if (!force && featureScan?.workspacePath === workspacePath && featureScan.digest === state.lastDigest) return;
        const scan = { workspacePath, digest: state.lastDigest, loading: true };
        featureScan = scan;
        if (force) refreshFeaturePanel();
        try {
          scan.report = await callUiAction('inventory', { workspacePath });
        } catch (error) {
          scan.error = error.message || '无法读取项目资料';
        } finally {
          scan.loading = false;
          if (featureScan === scan && featureProject() === workspacePath) refreshFeaturePanel();
        }
      }

      function featureListRows(workspacePath) {
        const saved = state.features.filter(f => !workspacePath || f.workspacePath === workspacePath);
        const scan = featureScan?.workspacePath === workspacePath ? featureScan : null;
        if (!scan?.report) return saved;
        const byId = new Map(), additions = [];
        const identity = f => JSON.stringify([(f.module || '').trim().toLowerCase(), f.name.trim().toLowerCase()]);
        const names = new Set(saved.map(identity));
        const refs = new Set(saved.map(f => f.sourceRef).filter(Boolean));
        scan.report.rows.forEach((r, index) => {
          if (r.featureId) {
            if (!byId.has(r.featureId) || r.refs.length) byId.set(r.featureId, r);
          } else if (!refs.has(r.sourceRef) && !names.has(identity(r))) {
            additions.push({ workspacePath, name:r.name, module:r.module, sourceRef:r.sourceRef,
              taskIds:[], status:'pending', match:r, index });
          }
        });
        return [...saved.map(f => ({ ...f, match:byId.get(f.id) })), ...additions];
      }

      function scopedFeatures() {
        return featureListRows(featureProject()).filter(f => !state.moduleFilter ||
          (f.module || '__UNASSIGNED__').toLowerCase() === state.moduleFilter.toLowerCase());
      }

      const workLabels = { missing:'缺少开发任务', extend:'补充原任务', reuse:'沿用原任务', decision:'范围待确认' };

      function renderTaskCheck(check, scoped) {
        if (!check) return '';
        if (check.outdated) return '<div class="ft-callout-box ft-callout-muted">上次核对的任务或依据已变化，请让 AI 重新核对，旧建议已隐藏。</div>';
        const names = new Map(scoped.map(f => [f.id, f.name]));
        const matches = item => item.features.some(id => names.has(id));
        const work = check.work.filter(matches), needs = check.coordination.filter(matches);
        if (!work.length) return '';
        const linked = item => item.features.map(id=>names.get(id)).filter(Boolean).join('、');
        const groups = Object.entries(workLabels).map(([key,label])=>{
          const items = work.filter(item => item.kind === key);
          if (!items.length) return '';
          return `<details class="ov-drawer"><summary>${label} · ${items.length}</summary><div class="ov-drawer-body">${items.map(item=>`
            <div class="ft-review" data-stage="${key}"><b>${esc(item.title)}</b>
              <small>${esc(linked(item))}</small>
              <div>${esc(item.reason)}</div><div class="ft-next">验收要求 · ${esc(item.acceptance)}</div>
              ${item.tasks.length ? `<div class="wp-links">${item.tasks.map(id=>`<button type="button" class="btn btn-outline btn-xs" data-open-task="${esc(id)}">${esc(id)}</button>`).join(' ')}</div>` : ''}
              ${item.history.length ? `<small>历史任务 · ${esc(item.history.join('、'))}</small>` : ''}
            </div>`).join('')}</div></details>`;
        });
        return `<div class="ft-task-check ft-callout-box">
          <div class="ft-callout-head"><b>任务核对 · ${new Set(work.flatMap(w=>w.features.filter(id=>names.has(id)))).size} 项功能</b>
            <small>仅供核对，未创建任务 · ${esc(new Date(check.checkedAt).toLocaleDateString())}</small></div>
          <div class="ov-drawer-row">${groups.join('')}
            <details class="ov-drawer ov-drawer-warn"><summary>需要协调 · ${needs.length}</summary><div class="ov-drawer-body">${needs.map(c=>`
              <div class="ft-review"><b>${esc(c.owner)}</b> · ${esc(c.request)}<small>${esc(linked(c))}</small></div>`).join('')}</div></details>
          </div></div>`;
      }

      function workPlanItems(plan) {
        return plan.items.filter(item => !state.moduleFilter ||
          item.modules.some(m => m.toLowerCase() === state.moduleFilter.toLowerCase()));
      }

      const actionNames = { develop:'可以开发', verify:'验证或复验', plan:'先写方案', recheck:'先核对',
        decide:'等你决定', wait:'等待条件', active:'执行中' };

      const runLabels = {pending:'等待派发',sent:'已派发，等待领取',running:'执行中',plan:'方案待确认',
        waiting:'需要协调',review:'待验收',done:'已完成',skipped:'已跳过',stopped:'未派发或已取消',error:'启动异常'};
      function renderAutomaticRun(plan, tasks) {
        if (!plan.automatic) return '';
        const {run,unavailable} = plan.automatic;
        const active = run?.state === 'active';
        const choices = tasks.filter(t => t.automatic);
        const status = {active:'本轮进行中',stopped:'后续派发已停止',finished:'本轮已结束',interrupted:'本轮已中断'};
        const title = active ? status.active : choices.length ? '自动推进 · 可选 '+choices.length+' 项' : '自动推进';
        if (!active && !choices.length && !run && !unavailable) return '';
        const history = run?.steps || [];
        const important = history.filter(s=>['running','sent','error','waiting','plan','review'].includes(s.state));
        const button = active ? '<button type="button" class="btn btn-xs btn-outline" id="stopAutoRun">停止后续派发</button>' :
          choices.length ? '<button type="button" class="btn btn-xs btn-primary" id="startAutoRun" '+(unavailable ? 'disabled' : '')+'>选择任务并启动</button>' : '';
        const row = step => `<div class="wp-row wp-step-row">
          <div class="wp-step-main"><button type="button" class="btn btn-xs btn-outline" data-open-task="${esc(step.taskId)}" data-open-tab="${step.state==='plan'?'plan':'overview'}">${esc(step.taskId)}</button>
          <b class="wp-run-badge" data-run-state="${esc(step.state)}">${esc(runLabels[step.state])}</b><span>${esc(step.title)}</span></div>
          ${step.note ? '<div class="wp-note">'+esc(step.note)+'</div>' : ''}</div>`;
        return `<div class="wp-auto${active ? ' is-running' : ''}">
          <div class="wp-title wp-auto-head"><span class="wp-auto-title"><span class="wp-auto-dot${active ? ' is-live' : ''}"></span><b>${title}</b></span>${button}</div>
          ${unavailable && (active || choices.length) ? '<div class="ft-change">'+esc(unavailable)+'</div>' : ''}
          ${important.length ? `<div class="wp-step-list">${important.slice(-3).reverse().map(row).join('')}</div>` : ''}
          ${run ? `<details class="ov-drawer ov-drawer-subtle"><summary>${status[run.state]} · 项目共选 ${history.length} 项，验收完成 ${history.filter(s=>s.state==='done').length} 项</summary>
            <div class="ov-drawer-body">${history.map(row).join('')}</div></details>` : ''}
        </div>`;
      }

      async function controlAutoRun(stop) {
        const workspacePath = featureProject();
        const scan = featureScan;
        if (!scan || scan.workspacePath !== workspacePath || scan.digest !== state.lastDigest) return;
        const plan = scan.report?.workPlan;
        if (!plan?.automatic) return;
        try {
          if (stop) {
            await callUiAction('auto_run_stop',{workspacePath,runId:plan.automatic.run.id});
            showToast('已停止后续派发。已领取的工作可以继续提交结果。');
          } else {
            const options = workPlanItems(plan).filter(i=>i.automatic);
            if (!options.length || plan.automatic.unavailable || plan.automatic.run?.state==='active') return;
            const matchedProj = (state.projects || []).find(p=>p.path===workspacePath);
            const projSessions = matchedProj?.recentSessions || [];
            const effTarget = matchedProj?.defaultDispatchTarget || state.preferences?.defaultDispatchTarget || 'project';
            const defConv = matchedProj?.defaultConversationId && projSessions.some(s=>s.id===matchedProj.defaultConversationId)
              ? matchedProj.defaultConversationId
              : projSessions[0]?.id || '';
            const select = projSessions.length ? {
              label:'派发会话位置',
              value:effTarget === 'project' ? defConv : '__DISPATCHER__',
              options:[
                ...projSessions.map(s=>({value:s.id,label:'对应项目会话 · '+s.title})),
                {value:'__DISPATCHER__',label:'后台独立空间 · taskboard/dispatcher（每项新开会话）'},
              ],
            } : undefined;
            const dialog = await openAppDialog({
              title:'自动推进 · '+workspacePath.split('/').pop(),
              message:'每项会在后台启动一个 AI 会话，按顺序执行并消耗模型额度。只处理本次勾选的任务。遇到需要你决定或协调的事项会先停下该项，继续其他独立工作。依照项目原有验收规则提交结果。',
              select,
              confirmText:'启动所选任务',checkboxes:options.map((i,index)=>({
                key:'task'+index,checked:!i.localChanges?.length,
                label:[actionNames[i.kind],i.taskId,i.title,i.localChanges?.length && '已有本地修改，请先核对'].filter(Boolean).join(' · '),
              })),
            });
            if (!dialog.confirmed) return;
            if (featureProject()!==workspacePath || featureScan!==scan || scan.digest!==state.lastDigest)
              return showToast('项目或任务已变化，请重新选择。');
            const selection = options.filter((_,index)=>dialog.options['task'+index])
              .map(({taskId,version,kind,localChanges})=>({taskId,version,kind,localChanges}));
            if (!selection.length) return showToast('未选择任务，本次没有启动。');
            const chosenConv = dialog.selectValue && dialog.selectValue !== '__DISPATCHER__' ? dialog.selectValue : '';
            const startPayload = chosenConv ? {workspacePath,selection,targetConversationId:chosenConv} : {workspacePath,selection};
            await callUiAction('auto_run_start',startPayload);
            showToast('已安排 '+selection.length+' 项，等待后台派发。');
          }
        } catch (error) { showToast(error.message); }
        await refreshSnapshot(true);
      }


      function renderWorkPlan(plan) {
        if (!plan) return '';
        const items = workPlanItems(plan);
        if (!items.length) {
          return `<section class="ov-panel ov-workplan-card wp" aria-label="下一步工作">
            <div class="ov-panel-head ov-wrap"><span class="ov-card-heading">下一步工作</span></div>
            <div class="ov-panel-scroll">
              ${renderAutomaticRun(plan, [])}
              <div class="ft-summary" style="margin-bottom:12px;">当前范围暂无待安排的任务或已登记功能。</div>
            </div>
          </section>`;
        }
        const tasks = items.filter(i => i.source === 'task');
        const running = plan.automatic?.run?.state === 'active';
        const first = !running && items.find(i => i.canStart);
        const related = new Set(items.flatMap(i => i.needIds));
        const needs = plan.needs.filter(n => related.has(n.id));
        const button = (id, approval) => `<button type="button" class="btn btn-xs btn-outline"
          data-open-task="${esc(id)}" data-open-tab="${approval ? 'plan' : 'overview'}">${esc(id)}</button>`;
        function row(item) {
          const links = (ids, label) => ids?.length ?
            `<div class="wp-links"><span>${label}</span>${ids.map(id => button(id)).join(' ')}</div>` : '';
          return `<div class="wp-row">
            <div class="wp-title">${item.taskId ? button(item.taskId,item.planApproval) :
              '<small class="wp-source-chip">'+(item.source === 'proposal' ? '建议 · 未建任务' : '功能')+'</small>'}
              ${item.priority === 'urgent' ? '<em class="wp-urgent-pill">紧急</em>' : ''}<b>${esc(item.title)}</b></div>
            <div class="wp-note">${esc(item.reason)}</div>
            ${item.localChanges?.length ? '<div class="ft-change wp-files">'+item.localChanges.map(path=>'<span class="wp-file-chip">'+esc(path)+'</span>').join('')+'</div>' : ''}
            <div class="wp-next-step">${esc(item.next)}</div>
            ${item.readyRequest ? '<details class="ov-drawer ov-drawer-inline wp-note"><summary>查看原协调请求</summary><div class="ov-drawer-body">'+esc(item.readyRequest)+'</div></details>' : ''}
            ${links(item.dependencies,'等待前置任务')}${links(item.unblocks,'完成后可解除以下任务的一项依赖')}
            ${links(item.relatedTasks,'相关任务')}
          </div>`;
        }
        const fold = (label, entries, render, tone = '') => entries.length ?
          `<details class="ov-drawer${tone ? ' ov-drawer-' + tone : ''}"><summary>${label} <b>${entries.length}</b></summary><div class="ov-drawer-body">${entries.map(render).join('')}</div></details>` : '';
        const need = n => {
          const links = items.filter(i=>i.needIds.includes(n.id));
          const tasks = links.filter(i=>i.taskId).map(i=>button(i.taskId,i.planApproval)).join(' ');
          const other = links.filter(i=>!i.taskId).map(i=>esc(i.title)).join('、');
          return `<div class="wp-row"><b>${esc(n.owner)}</b> · ${esc(n.request)}
            <div class="wp-links">${tasks} ${other}</div></div>`;
        };
        const other = items.filter(i => !i.taskId);
        return `<section class="ov-panel ov-workplan-card wp" aria-label="下一步工作">
          <div class="ov-panel-head ov-wrap">
            <div class="ov-head-title-group">
              <span class="ov-card-heading">下一步工作 · ${tasks.length} 个未完成任务</span>
            </div>
            ${first ? '<button type="button" class="btn btn-xs btn-outline" id="copyWorkStep">复制给 AI</button>' : ''}
          </div>
          <div class="ov-panel-scroll">
            ${renderAutomaticRun(plan,tasks)}
            <div class="wp-first${first ? '' : ' is-idle'}" ${running ? 'hidden' : ''}>${first ?
              '<div class="wp-first-head"><strong>建议先做 · '+actionNames[first.kind]+'</strong></div>'+row(first) :
              '<div class="wp-idle-text">当前没有可直接推进的事项，请先处理下方条件或查看执行进展。</div>'}</div>
            <div class="wp-groups-stack">
              ${tasks.length ? `<div class="wp-groups">${Object.entries(actionNames).map(([kind,label]) =>
                fold(label, tasks.filter(i=>i.kind===kind), row)).join('')}</div>` : ''}
              ${needs.length ? `<div class="wp-groups wp-needs">
                ${fold('需要你决定', needs.filter(n=>n.type==='decision'), need, 'warn')}
                ${fold('需要协调', needs.filter(n=>n.type==='resource'), need, 'warn')}</div>` : ''}
              ${other.length ? `<div class="wp-groups">
                ${fold('待验证功能',other.filter(i=>i.kind==='verify'),row)}
                ${fold('待核对功能',other.filter(i=>i.source==='feature' && i.kind!=='verify'),row)}
                ${fold('未建任务的建议',other.filter(i=>i.source==='proposal'),row)}</div>` : ''}
            </div>
          </div>
        </section>`;
      }

      function nextStepPrompt() {
        const project = featureProject();
        const plan = featureScan?.workspacePath === project && featureScan.digest === state.lastDigest && featureScan.report?.workPlan;
        if (plan?.automatic?.run?.state === 'active') return '';
        const item = plan && workPlanItems(plan).find(i => i.canStart);
        if (!item) return '';
        const target = item.taskId || item.title;
        return [
          `项目：${project}`,
          `目标：用 taskboard_work_plan 核实「${target}」可执行后，只推进这一步（${actionNames[item.kind]}）`,
          '',
          '请按以下要求执行：',
          '1. 先核对并保留工作区已有修改',
          '2. 按当前任务与验收要求推进，不重复领取或新建任务',
          '3. 遇技术选型、需求冲突或外部条件缺失时，列出影响与建议等我确认',
          '4. 缺少验证证据时保持待验收状态',
        ].join('\n');
      }


      function renderFeatures() {
        const workspacePath = featureProject();
        const scan = featureScan?.workspacePath === workspacePath ? featureScan : null;
        const stats = scan?.report?.stats;
        const scoped = scopedFeatures();
        const saved = scoped.filter(f => f.id).length;
        const project = workspacePath?.split('/').pop();
        const summary = !workspacePath ? '选择一个项目即可自动整理功能。当前展示各项目已保存的功能。' :
          scan?.loading ? '正在读取需求、原型和代码…' :
          scan?.error ? '未能更新功能列表，保留已保存的功能。' + scan.error :
          stats ? [stats.documents + ' 份文档', stats.screens + ' 条原型记录', stats.sourceFiles + ' 个源码文件',
            stats.unmatchedScreens && stats.unmatchedScreens + ' 条原型待核对',
            (stats.skipped || stats.truncated) && '仅读取了部分资料，跳过 ' + stats.skipped + ' 项'].filter(Boolean).join(' · ') : '';
        return `<div class="ov-feature-stack${scan?.report?.workPlan ? ' has-workplan' : ''}" id="featureList">
          ${renderWorkPlan(scan?.report?.workPlan)}
          <section class="ov-panel ov-ledger-card">
            <div class="ov-panel-head ov-wrap">
              <div class="ov-head-title-group">
                <span class="ov-card-heading">功能列表 · ${scoped.length} 项</span>
                <small class="ov-head-meta ft-muted">${esc(project || '全部项目')} · 已保存 ${saved} 项${scoped.length > saved ? ' · 自动发现 ' + (scoped.length - saved) + ' 项' : ''}</small>
              </div>
              <div class="ov-choices">
                <input type="search" class="ag-input ov-ft-search" id="ftSearch" placeholder="搜索功能或模块…" aria-label="搜索功能或模块" value="${esc(featureScope.query)}">
                ${workspacePath ? `<button type="button" class="btn btn-xs btn-outline" id="refreshFeatures" ${scan?.loading ? 'disabled' : ''}>重新整理</button>` : ''}
                <button type="button" class="btn btn-xs btn-outline" id="openInventory">盘点功能</button>
                <button type="button" class="btn btn-xs btn-primary" data-ft-edit="">＋ 补充功能</button>
              </div>
            </div>
            <div class="ov-panel-scroll">
              ${summary ? `<div class="ft-summary" role="status"><span>${esc(summary)}</span>${stats ? '<span class="ft-disclaimer">实现进度由 AI 评估，验收结果仅对应记录版本</span>' : ''}</div>` : ''}
              ${progressPanel(scoped, scan?.report?.taskCheck)}
              ${renderTaskCheck(scan?.report?.taskCheck, scoped)}
              <div id="ftResults">${renderFeatureResults(scoped)}</div>
            </div>
          </section>
        </div>`;
      }

      const stageLabels = {
        missing: '核心功能未接通', partial: '部分实现', scope: '范围待确认', hidden: '按要求隐藏',
        unknown: '依据不足', outdated: '需重新评估', connected: '主流程已有实现', none: '未评估',
      };
      const changeLabels = { code:'源码', requirements:'需求', prototype:'原型', task:'任务',
        tests:'测试', baseline:'旧报告', visual:'画面对比', reference:'依据' };
      const taskStatusText = key => ({pending:'待处理',in_progress:'进行中',review:'待确认',done:'已完成',archived:'已归档'}[key] || key);
      function changeText(c) {
        const name = c.file?.split('/').pop();
        const detail = c.from && c.to && c.from !== c.to ?
          taskStatusText(c.from) + ' → ' + taskStatusText(c.to) : c.detail;
        return [changeLabels[c.kind], name, detail].filter(Boolean).join(' · ');
      }
      function testText(t) {
        if (t && !t.total) return t.older ? '报告早于源码，未统计' : '缺少当前用例';
        return t ? '通过 ' + t.passed + '/' + t.total + '，失败 ' + t.failed + '，跳过 ' + t.skipped +
          (t.older ? '，早于源码 ' + t.older : '') : '';
      }
      function progressPanel(features,check) {
        const changed=features.filter(f=>f.assessment?.changes?.length);
        const history=features.filter(f=>f.assessment?.previous);
        const pending=(check?.pending||[]).filter(row=>features.some(f=>f.id===row.id));
        if (!changed.length && !history.length && !pending.length) return '';
        const count=changed.filter(f=>f.assessment.outdated).length;
        const rows=changed.map(f=>`<div class="ft-delta-item"><b>${esc(f.name)}</b> · ${f.assessment.changes.map(c=>esc(changeText(c))).join(' / ')}</div>`);
        const tasks=pending.map(p=>`<div class="ft-delta-item"><b>${esc(p.name)}</b> · ${esc(p.reason)}
          ${p.tasks.map(t=>esc(t.id+' '+(t.from===t.to ? '内容已更新' :
            (taskStatusText(t.from)||'新增')+' → '+(taskStatusText(t.to)||'已移除')))).join('、')}</div>`);
        return `<div class="ft-task-check ft-delta ft-callout-box">
          <div class="ft-callout-head"><b>进度变化</b><small>与每项功能上次评估对比</small></div>
          <div class="ov-drawer-row">
          ${changed.length ? `<details class="ov-drawer"><summary>需重新评估 ${count} · 仅验证依据变化 ${changed.length-count}</summary><div class="ov-drawer-body">${rows.join('')}</div></details>` : ''}
          ${tasks.length ? `<details class="ov-drawer"><summary>任务需重新核对 · ${tasks.length}</summary><div class="ov-drawer-body">${tasks.join('')}</div></details>` : ''}
          ${history.length ? `<details class="ov-drawer"><summary>最近两次评估对比 · ${history.length}</summary><div class="ov-drawer-body">
            ${history.map(f=>{
              const a=f.assessment, p=a.previous;
              return `<div class="ft-delta-item"><b>${esc(f.name)}</b> · ${esc(stageLabels[p.stage])} → ${esc(stageLabels[a.stage])}
                ${p.changes?.length ? '<small>'+p.changes.map(c=>esc(changeText(c))).join('<br>')+'</small>' : ''}
                <div>上次 · ${esc(p.finding)} · ${esc(testText(p.tests))}</div>
                <div>本次 · ${esc(a.finding)} · ${esc(testText(a.tests))}</div>
                ${p.next!==a.next ? `<div>下一步 · ${esc(p.next)} → ${esc(a.next)}</div>` : ''}
                <div>原型对比通过 · ${p.visual.passed}/${p.visual.total} → ${a.visual.passed}/${a.visual.total}${a.visual.unknown ? '，当前缺少有效结果 '+a.visual.unknown+' 项' : ''}</div></div>`;
            }).join('')}</div></details>` : ''}
          </div></div>`;
      }


      function implementationStage(f) {
        return f.assessment?.outdated ? 'outdated' : f.assessment?.stage || 'none';
      }
      function assessmentSummary(f) {
        const a = f.assessment;
        if (!a) return '';
        const updates=(a.changes||[]).map(c=>esc(changeText(c))).join('<br>');
        const prior=a.before && JSON.stringify(a.before.tests)!==JSON.stringify(a.tests) ?
          '<div>上次测试 · '+esc(testText(a.before.tests))+' → 本次 · '+esc(testText(a.tests))+'</div>' : '';
        const changes=updates ? '<div class="ft-change">'+updates+prior+'</div>' : '';
        if (a.outdated) return '<div class="ft-review" data-stage="outdated"><span class="ft-stage-tag">需重新评估</span>上次为'+
          esc(stageLabels[a.stage])+'。旧判断仅供参考。'+changes+'</div>';
        const t = a.tests, v = a.visual;
        const metrics = [
          t.total ? '相关测试通过 ' + t.passed + '/' + t.total : '暂无当前测试结果',
          t.failed && '失败 ' + t.failed, t.skipped && '跳过 ' + t.skipped, t.older && '早于源码 ' + t.older,
          v.total ? '原型对比通过 ' + v.passed + '/' + v.total : '无对应画面',
          v.failed.length && '有差异 ' + v.failed.length, v.unknown && '缺少对比结果 ' + v.unknown,
        ];
        return `<div class="ft-review" data-stage="${esc(a.stage)}">
          ${changes}
          <div class="ft-review-main"><strong>${stageLabels[a.stage]}</strong><span>${esc(a.finding)}</span></div>
          <div class="ft-next">下一步 · ${esc(a.next)}</div>
          <small class="ft-review-metrics">${esc(metrics.filter(Boolean).join(' · '))}</small>
        </div>`;
      }
      function assessmentEvidence(f) {
        const a = f.assessment;
        if (!a) return '';
        const lines = [
          ['评估时间', new Date(a.checkedAt).toLocaleString() + (a.revision ? ' · ' + a.revision.slice(0,10) : '')],
          ['核对的文件', a.sources.join('、')], ['测试报告', a.reports.join('、')],
          ['画面对比报告', a.visualReport], ['未达标的画面', a.visual.failed.join('、')],
          ['原判断', a.outdated && a.finding],
          ['变化来源',a.changes?.map(c=>c.file).filter(Boolean).join('、')],
        ];
        return lines.filter(([,v]) => v).map(([k,v]) => `<p>${k} · ${esc(v)}</p>`).join('');
      }
      function matchesStage(f, key) {
        if (key === 'changes') return !!f.assessment?.changes?.length;
        if (key === 'history') return !!f.assessment?.previous;
        if (key === 'visual') return !f.assessment?.outdated && !!f.assessment?.visual.failed.length;
        if (key === 'noReport') return f.assessment && !f.assessment.outdated && !f.assessment.tests.total;
        if (key === 'failed') return !!f.assessment?.tests.failed && (!f.assessment.outdated || f.assessment.changes?.some(c=>c.kind==='tests'));
        return !key || key === implementationStage(f);
      }

      function stageFilters(rows) {
        if (!rows.some(f => f.assessment) && !featureScope.stage) return '';
        const options = { '':'全部进度', ...stageLabels, changes:'依据有变化', history:'已更新判断', visual:'画面有差异', failed:'相关测试失败', noReport:'缺少当前测试报告' };
        const buttons = Object.entries(options).map(([key,title]) => {
          const n = rows.filter(f => matchesStage(f,key)).length;
          if (key && !n && key !== featureScope.stage) return '';
          return `<button type="button" class="ft-stat ft-stage-chip" data-ft-stage="${key}" aria-pressed="${featureScope.stage === key}">
            ${title} <b>${n}</b></button>`;
        });
        return `<div class="ft-progress" aria-label="实现进度"><span class="ft-filter-caption">AI 进度</span>${buttons.join('')}</div>`;
      }


      function renderFeatureResults(scoped) {
        const query = featureScope.query.trim().toLowerCase();
        const found = scoped.filter(f => !query ||
          [f.module, f.name, f.match?.name, f.assessment?.finding, f.assessment?.next, ...f.taskIds].some(v => v?.toLowerCase().includes(query)));
        const selected = found.filter(f => !featureScope.status || f.status === featureScope.status);
        const visible = selected.filter(f => matchesStage(f,featureScope.stage));
        const stages = Object.keys(stageLabels);
        const keys = Object.keys(featureLabels);
        const tasks = new Map(currentRows().map(t => [t.id, t]));
        const attention = f => f.taskIds.some(id => tasks.get(id)?.needsAttention);
        visible.sort((a,b) => keys.indexOf(a.status) - keys.indexOf(b.status) ||
          stages.indexOf(implementationStage(a)) - stages.indexOf(implementationStage(b)) ||
          Number(attention(b)) - Number(attention(a)) || (a.module || '').localeCompare(b.module || '') ||
          a.name.localeCompare(b.name, 'zh'));
        const pages = Math.max(1, Math.ceil(visible.length / 4));
        const page = Math.min(featureScope.page, pages - 1);
        const statusButton = (key, title, count) =>
          `<button class="ft-stat ft-state-tile${count === 0 && key !== '' && featureScope.status !== key ? ' is-zero' : ''}" type="button" data-ft-state="${key}" aria-pressed="${featureScope.status === key}">
            <span>${title}</span><b>${count}</b></button>`;
        const row = f => {
          const r = f.match;
          const links = f.taskIds.map(id => tasks.get(id)?.workspacePath === f.workspacePath ?
            `<button class="btn btn-xs btn-outline" data-open-task="${esc(id)}" title="${esc(tasks.get(id).title)}">${esc(id)}</button>` :
            `<small class="ft-archived-ref">${esc(id)} 已移除或归档</small>`).join('');
          const note = f.stale ? '关联任务有变动，请重新验证' : f.evidence;
          const coordination = f.taskIds.map(id => tasks.get(id)).find(t => t?.needsAttention);
          const reason = coordination?.waitingReason || (coordination?.awaitingPlanApproval ? '等待确认方案' : '');
          const meta = [state.selectedProject === '__ALL__' && f.workspacePath.split('/').pop(), f.module,
            !f.id ? '自动发现' : f.origin === 'organize' && 'AI 整理', attention(f) && '有任务需要协调',
            r?.frameCount && '原型 ' + r.frameCount + ' 条',
            r && (r.sourceFiles.length ? '找到相关代码' : r.mockFiles.length ? '仅找到模拟代码' :
              r.refs.length ? '未找到直接相关的代码' : f.sourceRef && '本次未找到原始资料'), f.build];
          const edit = f.id ? `data-ft-edit="${esc(f.id)}"` : `data-ft-auto="${f.index}"`;
          const evidence = r ? [
            ['来源', r.refs], ['原型示例', r.frames], ['AI 补充的原型', (f.prototypeRefs || []).filter(ref => !r.frames.includes(ref))], ['相关代码', r.sourceFiles],
            ['模拟代码', r.mockFiles], ['相关测试文件', r.testFiles], ['接口文档', r.apiFiles],
            ['可能相关的任务', r.taskIds.filter(id => !f.taskIds.includes(id))],
          ].filter(([,values]) => values.length) : [];
          return `<div class="ft-row">
            <div class="ft-row-top">
              <button type="button" class="ft-edit" ${edit}>
                <span class="ft-status" data-status="${esc(f.status)}">${featureLabels[f.status]}</span>
                <span class="ft-copy"><b>${esc(f.name)}</b><small>${esc(meta.filter(Boolean).join(' · '))}</small>
                  ${reason ? `<span class="ft-reason-pill" title="${esc(reason)}">${esc(reason)}</span>` : ''}
                  ${note ? `<span class="ft-note-line${f.stale ? ' is-stale' : ''}">${esc(note)}</span>` : ''}</span>
              </button>
              <div class="ov-choices ft-row-actions">${links}<button class="btn btn-xs btn-outline" ${edit}>详情</button></div>
            </div>
            ${assessmentSummary(f)}
            ${evidence.length || f.assessment ? `<details class="ft-sources ov-drawer ov-drawer-subtle"><summary>查看依据</summary>
              <div class="ov-drawer-body ft-evidence-list">
                ${assessmentEvidence(f)}
                ${r && r.name !== f.name ? `<p>原名称 · ${esc(r.name)}</p>` : ''}
                ${evidence.map(([k,v]) => `<p>${k} · ${esc(v.join('、'))}</p>`).join('')}
              </div>
            </details>` : ''}
          </div>`;
        };
        return `${scoped.length ? `<div class="ft-stats">${statusButton('', '全部功能', found.length)}
            ${keys.map(k => statusButton(k, featureLabels[k], found.filter(f => f.status === k).length)).join('')}</div>` : ''}
          ${stageFilters(selected)}
          ${visible.length ? `<div class="ft-cards">${visible.slice(4 * page, 4 * page + 4).map(row).join('')}</div>` :
            `<div class="ft-empty">${scoped.length ? '当前筛选下没有功能' : featureScan?.loading ? '正在整理功能列表…' :
              '当前范围没有识别到功能，实际可用性未知。'}</div>`}
          ${pages > 1 ? `<div class="ov-pager"><button class="btn btn-xs btn-outline" data-ft-page="${page-1}" ${page ? '' : 'disabled'}>上一页</button>
            ${page+1} / ${pages}<button class="btn btn-xs btn-outline" data-ft-page="${page+1}" ${page+1===pages ? 'disabled' : ''}>下一页</button></div>` : ''}`;
      }

      function linkFeature(task) {
        const choices = featureListRows(task.workspacePath);
        const optionKey = f => f.id || 'auto:' + f.index;
        if (!choices.length) return editFeature('', task);
        featureDialog.innerHTML = `<form class="ft-form">
          <div class="ft-head"><strong>关联功能</strong>
            <button type="button" class="btn btn-xs btn-outline" id="ftCancel">取消</button></div>
          <div>${esc(task.id)} · ${esc(task.title)}</div>
          <label>同项目功能<select class="ag-select" name="feature">
            ${choices.map(f => selectOptionHtml(optionKey(f), [f.module, f.name, featureLabels[f.status]].filter(Boolean).join(' · '), '')).join('')}
          </select></label>
          <div class="ft-muted">下一步核对详情，保存后才会关联。已验证可用的功能增加未完成任务后需重新验证。</div>
          <div class="ft-actions">
            <button type="button" class="btn btn-outline" id="ftNew">另登记新功能</button>
            <button type="submit" class="btn btn-primary">核对关联</button>
          </div>
        </form>`;
        const form = featureDialog.querySelector('form');
        const proceed = id => {
          featureDialog.close();
          editFeature(id, task);
        };
        form.querySelector('#ftCancel').onclick = () => featureDialog.close();
        form.querySelector('#ftNew').onclick = () => proceed('');
        form.onsubmit = e => {
          e.preventDefault();
          const choice = choices.find(f => optionKey(f) === form.elements.namedItem('feature').value);
          if (choice && !choice.id && featureScan?.report?.rows[choice.index] === choice.match) {
            featureDialog.close();
            return editFeature('', task, { ...choice.match, workspacePath: task.workspacePath });
          }
          if (!choice || !state.features.some(f => f.id === choice.id && f.version === choice.version)) {
            featureDialog.close();
            showToast('功能记录已变化，请重新选择');
            return;
          }
          proceed(choice.id);
        };
        featureDialog.showModal();
      }

      function editFeature(id, seed, candidate) {
        const f = state.features.find(v => v.id === id);
        const project = f?.workspacePath || candidate?.workspacePath || seed?.workspacePath || (state.selectedProject === '__ALL__' ? '' : state.selectedProject);
        const projects = new Map(state.projects.map(p => [p.path, p.name]));
        if (project && !projects.has(project)) projects.set(project, project);
        const initialModule = f?.module ?? candidate?.module ?? seed?.module ?? (state.moduleFilter === '__UNASSIGNED__' ? '' : state.moduleFilter);
        const taskRows = currentRows();
        const sourceRef = f?.sourceRef || candidate?.sourceRef || '';
        const history = f?.history || [];
        const prior = f?.priorChecks || [];
        const checks = f?.checks || [];
        const logEntry = h => `<p>${esc([fmtTime(h.at), h.name, h.context, h.build,
          featureLabels[h.status], h.evidence, h.taskIds?.join('、')].filter(Boolean).join(' · '))}</p>`;
        featureDialog.innerHTML = `<form class="ft-form">
          <div class="ft-head"><strong>${f ? '功能详情' : '登记功能'}</strong>
            <button type="button" class="btn btn-xs btn-outline" id="ftCancel">关闭</button></div>
          <label>所属项目<select name="workspacePath" class="ag-select" required ${f || seed || candidate ? 'disabled' : ''}>
            <option value="">选择项目</option>${[...projects].map(([value,name]) => selectOptionHtml(value,name,project)).join('')}</select></label>
          ${f?.assessment ? assessmentSummary(f) + '<details><summary>查看评估依据</summary>' + assessmentEvidence(f) + '</details>' : ''}
          ${sourceRef ? `<div class="ft-muted">盘点来源 · ${esc(sourceRef)}</div>` : ''}
          ${candidate && !f && candidate.taskIds.length ? `<div class="ft-muted">可能相关 · ${esc(candidate.taskIds.join('、'))}。请核对后手动关联。</div>` : ''}
          <label>功能名称<input name="name" class="ag-input" required maxlength="120" placeholder="填写用户可完成的操作" value="${esc(f?.name || candidate?.name)}"></label>
          <label>所属模块（可选）<input name="module" class="ag-input" maxlength="80" placeholder="留空则不分组" value="${esc(initialModule)}"></label>
          <div class="ft-pair">
            <label>当前状态<select class="ag-select" name="status">${Object.entries(featureLabels).map(([k,v]) => selectOptionHtml(k,v,f?.status || 'pending')).join('')}</select></label>
            <label>验证版本<input class="ag-input" name="build" maxlength="120" value="${esc(f?.build)}" placeholder="版本号或修订标识"></label>
          </div>
          <label>关联任务（可选）<select class="ag-select" id="ftTask"></select></label>
          <input class="ag-input" name="taskIds" aria-label="关联任务编号" value="${esc(f?.taskIds.join(', '))}" placeholder="可输入多个编号，用逗号分隔">
          ${checks.length ? `<details open><summary>已关联任务的验收清单（${checks.filter(i => i.checked).length} / ${checks.length}）</summary>
            ${checks.map(i => `<p>${i.checked ? '已核对' : '待核对'} · ${esc(i.taskId)} · ${esc(i.text)}</p>`).join('')}</details>` : ''}
          <label>验证依据或待协调事项<textarea name="evidence" class="ag-input" maxlength="2000" rows="3"
            placeholder="按项目要求记录验证条件、结果和证据位置，或说明需要协调的事项">${esc(f?.evidence)}</textarea></label>
          <div class="ft-muted" id="ftHint"></div>
          ${prior.length ? `<details><summary>原验收记录（${prior.length}）</summary>${prior.map(logEntry).join('')}</details>` : ''}
          ${history.length ? `<details><summary>变更记录（${history.length}）</summary>${history.map(logEntry).join('')}</details>` : ''}
          <div role="alert" id="ftError"></div>
          <div class="ft-actions"><button class="btn btn-primary" type="submit">保存记录</button></div>
        </form>`;
        const form = featureDialog.querySelector('form');
        const field = name => form.elements.namedItem(name);
        const ids = () => field('taskIds').value.split(/[,，\s]+/).filter(Boolean);
        const picker = field('ftTask');
        const updateTasks = () => {
          const rows = taskRows.filter(t => t.workspacePath === field('workspacePath').value);
          picker.innerHTML = '<option value="">从任务添加，优先显示未完成项</option>' +
            rows.sort((a,b) => Number(a.status === 'done') - Number(b.status === 'done'))
              .map(t => selectOptionHtml(t.id, t.id + ' · ' + t.title, '')).join('');
        };
        updateTasks();
        field('workspacePath').onchange = () => { field('taskIds').value = ''; updateTasks(); };
        picker.onchange = () => {
          const task = taskRows.find(t => t.id === picker.value && t.workspacePath === field('workspacePath').value);
          if (!task) return;
          field('taskIds').value = [...new Set([...ids(), task.id])].join(', ');
          if (!f && !candidate && !field('module').value) field('module').value = task.module || '';
          if (!field('name').value) field('name').value = task.title.slice(0,120);
          if (!f && !field('evidence').value && task.waitingReason && field('status').value === 'pending') {
            field('evidence').value = task.waitingReason;
            updateHint();
          }
          picker.value = '';
        };
        const updateHint = () => {
          const status = field('status').value;
          const proof = ['available','unavailable'].includes(status);
          field('build').required = proof;
          field('evidence').required = proof || status === 'blocked';
          form.querySelector('#ftHint').textContent = proof ? '请核对版本和实测依据。确认可用前，关联任务须已完成验收。' :
            status === 'blocked' ? '请写明需要协调的事项。功能记录不会自动修改任务或发送通知。' :
            f?.stale ? '关联任务已变更，原依据仅供参考。' :
            field('evidence').value && !f ? '已带入任务的协调原因，请核对功能范围和状态。' : '具体检查项由项目和关联任务定义。';
        };
        field('status').onchange = updateHint;
        updateHint();
        field('ftCancel').onclick = () => featureDialog.close();
        form.onsubmit = async e => {
          e.preventDefault();
          const data = Object.fromEntries(new FormData(form));
          const submit = form.querySelector('[type="submit"]');
          submit.disabled = true;
          try {
            const saved = await callUiAction('save_feature', { ...data, sourceRef, workspacePath: field('workspacePath').value,
              taskIds: ids(), id: f?.id, ifVersion: f?.version });
            featureDialog.close();
            Object.assign(featureScope, { status: featureScope.status ? data.status : '', page: 0 });
            if (state.moduleFilter && state.moduleFilter.toLowerCase() !== (data.module.trim() || '__UNASSIGNED__').toLowerCase()) state.moduleFilter = '';
            await refreshSnapshot(true);
            candidate?.saved?.(saved.id);
            showToast('已保存功能记录');
          } catch (err) {
            form.querySelector('[role="alert"]').textContent = err.message;
          } finally { submit.disabled = false; }
        };
        if (seed) {
          picker.value = seed.id;
          picker.onchange();
          if (f?.status === 'available') {
            field('status').value = 'pending';
            field('build').value = '';
            field('evidence').value = '';
            updateHint();
            form.querySelector('#ftHint').textContent = '新增未完成任务，保存后将转为待验证，原版本和依据保留在变更记录中。';
          }
        }
        featureDialog.showModal();
      }

      document.querySelector('.workspace-body').addEventListener('input', e => {
        if (e.target.id !== 'ftSearch') return;
        featureScope.query = e.target.value;
        featureScope.page = 0;
        document.getElementById('ftResults').innerHTML = renderFeatureResults(scopedFeatures());
      });
      document.querySelector('.workspace-body').addEventListener('click', e => {
        if (e.target.closest('#startAutoRun')) return controlAutoRun(false);
        if (e.target.closest('#stopAutoRun')) return controlAutoRun(true);
        if (e.target.closest('#copyWorkStep')) return copyText(nextStepPrompt(), '下一步要求');
        if (e.target.closest('#refreshFeatures')) {
          featureScan = null;
          return refreshSnapshot(true);
        }
        const auto = e.target.closest('[data-ft-auto]');
        if (auto) {
          const candidate = featureScan?.report?.rows[Number(auto.dataset.ftAuto)];
          if (candidate && featureProject() === featureScan.workspacePath)
            editFeature('', null, { ...candidate, workspacePath: featureScan.workspacePath });
          return;
        }
        const link = e.target.closest('[data-ft-link]');
        if (link) {
          const task = currentRows().find(t => t.id === link.dataset.ftLink && t.status !== 'done');
          if (task) linkFeature(task);
          return;
        }
        if (e.target.closest('#openInventory')) return openInventory();
        const button = e.target.closest('[data-ft-state], [data-ft-stage], [data-ft-edit], [data-ft-page]');
        if (!button) return;
        if ('ftEdit' in button.dataset) return editFeature(button.dataset.ftEdit);
        if ('ftState' in button.dataset) {
          featureScope.status = button.dataset.ftState;
          featureScope.stage = '';
        }
        if ('ftStage' in button.dataset) featureScope.stage = button.dataset.ftStage;
        featureScope.page = Number(button.dataset.ftPage || 0);
        const savedOvScroll = captureOverviewScrollState();
        renderOverviewView(getFilteredTasks());
        if (savedOvScroll) restoreOverviewScrollState(savedOvScroll);
      });

      function overviewGroups(tasks) {
        const open = tasks.filter(t => t.status !== 'done');
        const rank = t => t.unavailable ? 0 : t.needsAttention ? 1 : t.failedCheck ? 2 :
          t.needsRetest ? 3 : t.status === 'in_progress' ? 4 : 5;
        const pending = [...open].sort((a, b) => rank(a) - rank(b));
        const linked = new Map();
        for (const f of state.features || []) {
          if (!linked.has(f.workspacePath)) linked.set(f.workspacePath, new Set());
          const ids = linked.get(f.workspacePath);
          for (const id of f.taskIds) ids.add(id);
        }
        const scopedPlan = typeof featureScan !== 'undefined' && featureScan && featureScan.workspacePath === featureProject() &&
          featureScan?.report?.workPlan;
        const planned = scopedPlan && new Map(scopedPlan.items.filter(i=>i.taskId).map(i=>[i.taskId,i]));
        const ready = pending.filter(t => t.dependenciesMet && !t.assigned && !t.needsAttention &&
          (t.status === 'pending' || (t.status === 'review' && t.needsRetest)) &&
          (!planned || ['develop','plan','verify'].includes(planned.get(t.id)?.kind)));
        return [
          ['open', '未完成', pending],
          ['ready', '可推进', ready],
          ['unlinked', '未关联功能', pending.filter(t => !linked.get(t.workspacePath)?.has(t.id))],
          ['running', '进行中', open.filter(t => t.status === 'in_progress')],
          ['pending', '待处理', open.filter(t => t.status === 'pending')],
          ['review', '待确认', open.filter(t => t.status === 'review')],
          ['attention', '待我协调', open.filter(t => t.needsAttention)],
          ['dependency', '等前置', open.filter(t => !t.dependenciesMet)],
          ['bugs', '外部 Bug', open.filter(t => t.externalBug)],
          ['new', '新模块', open.filter(t => t.newModule)],
          ['unavailable', '功能不可用', tasks.filter(t => t.unavailable)],
          ['verify', '待验证', open.filter(t => t.needsVerification)],
          ['failed', '检查异常', open.filter(t => t.failedCheck)],
          ['done', '已完成', tasks.filter(t => t.status === 'done')],
        ];
      }

      function renderOverviewQueue(tasks) {
        const groups = overviewGroups(tasks);
        const [key, label, rows] = groups.find(g => g[0] === state.overviewGroup) || groups[0];
        const pages = Math.max(1, Math.ceil(rows.length / 6));
        const page = Math.min(pages - 1, state.overviewPage);
        const sourceKnown = tasks.some(t => t.externalSourceId && t.externalKey);
        const hints = {
          open: '优先展示已登记不可用、待协调和检查异常的任务。分类可重叠。',
          ready: '前置已满足、无需等待协调且未绑定会话的待处理或待复验任务。仍须按项目规则确认方案和验收。',
          unlinked: '仅列出还没关联功能的未完成任务。文档匹配仅供参考，通用维护任务可以不关联。',
          running: '以任务领取状态为准，不代表会话始终在线。',
          unavailable: '依据「功能不可用」标签。请在复验恢复后移除，关闭卡片不会自动清除。',
          verify: '包括待复验、严格验收未通过、待验收的任务及「待验证」标签。',
          failed: '最近门禁失败、复审退修或报告未通过，仍需核实用户影响。',
          attention: '等待人工协助或方案确认。仅依赖前置任务的卡片另列。',
          dependency: '完成前置任务后重新检查，等待依赖不等于需要人工介入。',
          bugs: sourceKnown ? '仅统计已关联的缺陷和「外部 Bug」标签。不自动同步外部系统。' :
            '本范围没有登记来源编号，外部反馈总量未知。可手动关联来源和编号。',
          new: '依据「新模块」标签。点击查看范围、依赖和验收清单。',
          done: '仅说明卡片已完成。实际功能可用性需查看对应版本的验收记录。',
        };
        const taskRow = t => {
          const markers = [
            t.unavailable && '功能不可用', t.needsRetest && '待复验',
            t.failedCheck && '检查异常', t.newModule && '新模块', t.externalBug && '外部 Bug',
            t.externalKey && [t.externalSourceId, t.externalKey].filter(Boolean).join(' / '),
            t.awaitingPlanApproval && '待确认方案',
            t.waitingHuman && (t.waitingReason || '等待协调'),
            t.dependencyIds?.length && '等待 ' + t.dependencyIds.join('、'),
            t.status === 'in_progress' && (t.assigned ? t.modelDisplay || '已绑定会话' : '未绑定会话'),
          ].filter(Boolean);
          const context = [t.id, state.selectedProject === '__ALL__' && t.projectName, t.module,
            t.priority === 'urgent' && '紧急'].filter(Boolean).join(' · ');
          const entry = `<button type="button" data-open-task="${esc(t.id)}" data-open-tab="${t.awaitingPlanApproval ? 'plan' : 'overview'}" class="ov-entry">
            <span class="ov-entry-body"><small>${esc(context)}</small>
              <b>${esc(t.title)}</b>
              ${markers.length ? `<span class="ov-cause">${esc(markers.join(' · '))}</span>` : ''}
            </span>${renderStatusPillHtml(t.status, t.awaitingPlanApproval)}
          </button>`;
          if (key === 'unlinked') {
            return `<div class="ov-link-row">${entry}
              <button type="button" class="btn btn-xs btn-outline" data-ft-link="${esc(t.id)}">关联功能</button>
            </div>`;
          }
          if (t.status === 'pending' && t.dependenciesMet && !t.needsAttention && !t.assigned) {
            return `<div class="ov-entry-row">${entry}<button type="button" class="btn btn-xs btn-outline" data-quick-dispatch="${esc(t.id)}" title="立即派发执行">执行</button></div>`;
          }
          if (t.status === 'review' && !t.awaitingPlanApproval && t.batchReviewEligible) {
            return `<div class="ov-entry-row">${entry}<button type="button" class="btn btn-xs btn-primary" data-quick-complete="${esc(t.id)}" data-has-wt="${t.hasWorktree ? '1' : '0'}" title="一键合并验收">验收</button></div>`;
          }
          return entry;
        };
        const coreGroups = new Set(['open', 'ready', 'attention', 'review', 'done']);
        const visibleGroups = groups.filter(([id, , items]) => coreGroups.has(id) || items.length > 0 || key === id);
        const tab = ([id, name, items]) =>
          `<button type="button" class="ov-category${items.length === 0 ? ' is-zero' : ''}" data-ov-group="${id}" aria-pressed="${key === id}"><span>${name}</span><b>${items.length}</b></button>`;
        const summary = groups.find(([id]) => id === 'unavailable')[2];
        const concern = summary.length ? summary.slice(0, 3).map(t => esc(t.title)).join('、') +
          (summary.length > 3 ? ' 等' : '') : '未登记的功能可用性未知';
        return `<section class="ov-panel ov-queue-card" id="overviewTaskQueue">
          <div class="ov-panel-head ov-wrap">
            <div class="ov-queue-head-left">
              <span class="ov-card-heading">任务队列</span>
              ${
                summary.length > 0
                  ? `<button type="button" class="ov-impact has-issues" data-ov-group="unavailable">
                       <strong>不可用 · ${summary.length}</strong><span>${concern}</span>
                     </button>`
                  : `<span class="ov-queue-empty-note">${concern}</span>`
              }
            </div>
            <div class="ov-choices">
              <button class="btn btn-xs btn-outline" data-ov-create="功能不可用">+ 新建不可用任务</button>
              <button class="btn btn-xs btn-outline" data-ov-create="外部 Bug">+ 外部 Bug</button>
              <button class="btn btn-xs btn-outline" data-ov-create="新模块">+ 新模块</button>
            </div>
          </div>
          <div class="ov-queue">
            <div class="ov-categories">${visibleGroups.map(tab).join('')}</div>
            <div class="ov-results">
              <div class="ov-caption"><span>${esc(hints[key] || label + ' · 点击任务查看验收与协调详情。')}</span><span class="ov-caption-count">共 ${rows.length} 项</span></div>
              ${rows.length ? `<div class="ov-entry-list">${rows.slice(page * 6, page * 6 + 6).map(taskRow).join('')}</div>` :
                `<div class="col-empty">当前范围暂无「${label}」记录</div>`}
              ${pages > 1 ? `<div class="ov-pager">
                <button class="btn btn-xs btn-outline" data-ov-page="${page-1}" ${!page ? 'disabled' : ''}>上一页</button>
                ${page+1} / ${pages}
                <button class="btn btn-xs btn-outline" data-ov-page="${page+1}" ${page+1===pages ? 'disabled' : ''}>下一页</button>
              </div>` : ''}
            </div>
          </div>
        </section>`;
      }


      function renderOverviewView(tasks) {
        const container = document.getElementById('overviewView');
        const total = tasks.length;
        const doneCount = tasks.filter((t) => t.status === 'done').length;
        const openCount = total - doneCount;
        const reviewCount = tasks.filter((t) => t.status === 'review').length;
        const planPendingCount = tasks.filter((t) => isTaskAwaitingPlan(t)).length;
        const inProgressCount = tasks.filter((t) => t.status === 'in_progress').length;
        const pendingCount = tasks.filter((t) => t.status === 'pending').length;
        const attentionCount = tasks.filter(t => t.needsAttention).length;
        const waitingHumanCount = tasks.filter(t => t.waitingHuman).length;
        const doneRatio = total ? Math.round((doneCount / total) * 100) : 0;
        const donePct = total ? (doneCount / total * 100).toFixed(1) + '%' : '—';
        const sec = state.overviewSection || 'all';
        const showPlan = sec === 'all' || sec === 'plan';
        const showQueue = sec === 'all' || sec === 'queue';
        const showModules = sec === 'all' || sec === 'modules';

        // Group tasks by module
        const isUiCard = (t) =>
          Array.isArray(t.tags) &&
          t.tags.some((tag) => {
            const k = String(tag || '').trim().toLowerCase();
            return k === 'ui' || k.includes('界面') || k.includes('视觉') || k.includes('样式') || k === 'frontend';
          });
        const modMap = new Map();
        for (const t of tasks) {
          const rawMod = String(t.module || '').trim();
          const key = rawMod ? rawMod.toLowerCase() : '__UNASSIGNED__';
          let bucket = modMap.get(key);
          if (!bucket) {
            bucket = {
              key,
              label: rawMod || '未分组',
              filterValue: rawMod || '__UNASSIGNED__',
              total: 0,
              done: 0,
              review: 0,
              reviewIds: [],
              reviewUi: 0,
              inProgress: 0,
              pending: 0,
              attention: 0,
              lastUpdatedAt: 0,
            };
            modMap.set(key, bucket);
          }
          bucket.total += 1;
          if (t.status === 'done') bucket.done += 1;
          else if (t.status === 'review') {
            bucket.review += 1;
            if (t.batchReviewEligible) {
              bucket.reviewIds.push(t.id);
              if (isUiCard(t)) bucket.reviewUi += 1;
            }
          } else if (t.status === 'in_progress') bucket.inProgress += 1;
          else bucket.pending += 1;
          if (t.unavailable || t.needsAttention || t.failedCheck || t.needsRetest || (t.status !== 'done' && !t.dependenciesMet)) bucket.attention += 1;
          if (Number(t.updatedAt || 0) > bucket.lastUpdatedAt) bucket.lastUpdatedAt = Number(t.updatedAt || 0);
        }

        const modules = [...modMap.values()].sort((a, b) => {
          if (a.key === '__UNASSIGNED__') return 1;
          if (b.key === '__UNASSIGNED__') return -1;
          const aOpen = a.total - a.done;
          const bOpen = b.total - b.done;
          if ((aOpen > 0) !== (bOpen > 0)) return aOpen > 0 ? -1 : 1;
          return b.total - a.total || a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' });
        });

        // Domain tag distribution
        const tagStats = new Map();
        for (const t of tasks) {
          for (const tag of t.tags || []) {
            const k = tag.toLowerCase();
            const prev = tagStats.get(k) || { name: tag, total: 0, done: 0 };
            prev.total += 1;
            if (t.status === 'done') prev.done += 1;
            tagStats.set(k, prev);
          }
        }
        const tagList = [...tagStats.values()].sort((a, b) => b.total - a.total).slice(0, 8);

        // Recent updates
        const recentTasks = [...tasks]
          .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
          .slice(0, 6);

        const hasFilters = Boolean(
          state.moduleFilter || state.tagFilter || state.priorityFilter || (state.searchQuery && state.searchQuery.trim()) || state.humanOnly
        );
        const featureCount = scopedFeatures().length;
        const kpiActive = (g) => showQueue && state.overviewGroup === g ? ' is-active' : '';

        const selWs = state.selectedProject && state.selectedProject !== '__ALL__' ? state.selectedProject : '';
        const ts = state.triageSummary || null;
        const scopedTriageCounts =
          selWs && ts?.byWorkspace
            ? ts.byWorkspace[selWs] || { inbox: 0, in_progress: 0, ready_writeback: 0, total: 0 }
            : ts?.counts || { inbox: 0, in_progress: 0, ready_writeback: 0, total: 0 };
        const hasConnections = Number(ts?.connectionsTotal ?? ts?.connectionCount ?? 0) > 0 || Number(scopedTriageCounts.total || 0) > 0;
        const wbReadyCount = Number(scopedTriageCounts.ready_writeback || 0);
        const inboxTriageCount = Number(scopedTriageCounts.inbox || 0);
        const inProgTriageCount = Number(scopedTriageCounts.in_progress || 0);
        const openTriageTotal = wbReadyCount + inboxTriageCount + inProgTriageCount;
        const boardBugTasks = tasks.filter((t) => t.status !== 'done' && t.externalBug);
        const fourthKpiGroup = boardBugTasks.length > 0 ? 'bugs' : 'open';
        const triageKpiVal = hasConnections ? (wbReadyCount > 0 ? wbReadyCount : openTriageTotal) : boardBugTasks.length;
        const triageKpiSub = hasConnections
          ? `待回写 ${wbReadyCount} · 待分析 ${inboxTriageCount}${inProgTriageCount ? ` · 修复中 ${inProgTriageCount}` : ''}`
          : boardBugTasks.length > 0
            ? `外部 Bug 任务 ${boardBugTasks.length} 项`
            : `未启用连接器 · 待处理 ${openCount}`;

        const renderBugLoopCard = () => {
          const rawTop = Array.isArray(ts?.topItems) ? ts.topItems : [];
          const scopedTop = rawTop
            .filter((it) => !selWs || !it.workspacePath || it.workspacePath === selWs)
            .filter((it) => !state.moduleFilter || (it.module || '__UNASSIGNED__').toLowerCase() === state.moduleFilter.toLowerCase())
            .slice(0, 4);
          const linkedIds = new Set(scopedTop.map((it) => it.linkedTaskId).filter(Boolean));
          const extraBugTasks = boardBugTasks.filter((t) => !linkedIds.has(t.id)).slice(0, Math.max(0, 4 - scopedTop.length));
          const shortKey = (k) => {
            const s = String(k || '');
            return s.length > 10 ? s.slice(-7) : s;
          };
          const renderExtRow = (it) => {
            const diag = it.diagnosis;
            const conf = Number(diag?.confidence || 0);
            const confCls = conf >= 80 ? '' : conf >= 55 ? 'is-mid' : 'is-low';
            const firstFile = Array.isArray(diag?.suspectedFiles) && diag.suspectedFiles[0] ? diag.suspectedFiles[0] : '';
            const isReadyWb = it.effectiveStage === 'ready_writeback';
            const isDiagnosing = it.triageState === 'diagnosing';
            const pillCls = isReadyWb ? 'is-writeback' : isDiagnosing ? 'is-diagnosing' : '';
            return `<div class="ov-bug-item${isReadyWb ? ' is-ready-wb' : ''}">
              <div class="ov-bug-top">
                <div class="ov-bug-ident">
                  <span class="ov-bug-key">#${esc(shortKey(it.externalKey))}</span>
                  ${it.module ? `<span class="ft-muted" style="font-size:11.5px;">${esc(it.module)}</span>` : ''}
                </div>
                <span class="ov-bug-pill ${pillCls}">${esc(isDiagnosing ? 'AI 分析中…' : it.stageLabel || '待分析')}</span>
              </div>
              <button type="button" class="ov-bug-title" data-ov-open-triage="${esc(it.effectiveStage || 'inbox')}" data-triage-item-id="${esc(it.id)}">${esc(it.title)}</button>
              ${
                diag
                  ? `<div class="ov-bug-diag-strip">
                      <span class="ov-bug-conf"><span>AI 置信度 ${conf}%</span><span class="ov-bug-conf-track"><span class="ov-bug-conf-fill ${confCls}" style="width:${conf}%;"></span></span></span>
                      ${firstFile ? `<span class="ov-bug-file" title="${esc(firstFile)}">${esc(firstFile)}</span>` : ''}
                    </div>
                    ${diag.rootCauseSummary ? `<div class="ov-bug-summary">${esc(diag.rootCauseSummary)}</div>` : ''}`
                  : isDiagnosing
                    ? `<div class="ov-bug-diag-strip"><span>Antigravity 正在执行只读根因定位…</span></div>`
                    : ''
              }
              <div class="ov-bug-foot">
                <div style="display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <span class="ft-muted" style="font-size:11.5px;">${esc(it.connectionName || it.pluginId || '外部工单')}</span>
                  ${it.linkedTaskId ? `<button type="button" class="btn btn-xs btn-outline" data-open-task="${esc(it.linkedTaskId)}">${esc(it.linkedTaskId)}</button>` : ''}
                </div>
                <div style="display:inline-flex;align-items:center;gap:6px;">
                  ${
                    isReadyWb
                      ? `<button type="button" class="btn btn-xs btn-writeback-cta" data-ov-triage-writeback="${esc(it.id)}">✓ 验收回写</button>`
                      : `<button type="button" class="btn btn-xs btn-outline" data-ov-open-triage="${esc(it.effectiveStage || 'inbox')}" data-triage-item-id="${esc(it.id)}">${diag ? '转任务修复' : '去分析'}</button>`
                  }
                </div>
              </div>
            </div>`;
          };
          const renderBoardBugRow = (t) => `<div class="ov-bug-item">
            <div class="ov-bug-top">
              <div class="ov-bug-ident">
                <span class="ov-bug-key">${esc(t.externalKey ? '#' + shortKey(t.externalKey) : t.id)}</span>
                ${t.module ? `<span class="ft-muted" style="font-size:11.5px;">${esc(t.module)}</span>` : ''}
              </div>
              ${renderStatusPillHtml(t.status, t.awaitingPlanApproval)}
            </div>
            <button type="button" class="ov-bug-title" data-open-task="${esc(t.id)}">${esc(t.title)}</button>
            <div class="ov-bug-foot">
              <span class="ft-muted" style="font-size:11.5px;">${esc(t.externalSourceId || '看板外部 Bug')}</span>
              <button type="button" class="btn btn-xs btn-outline" data-open-task="${esc(t.id)}">查看任务</button>
            </div>
          </div>`;

          return `<aside class="ov-bug-loop-card" aria-label="Bug 根因分析与回写">
            <div class="ov-panel-head ov-wrap">
              <div class="ov-head-title-group">
                <span class="ov-card-heading">Bug 根因分析与回写</span>
                <div class="ov-bug-loop-pills">
                  ${wbReadyCount > 0 ? `<span class="ov-bug-pill is-writeback">待回写 ${wbReadyCount}</span>` : ''}
                  <span class="ov-bug-pill">待分析 ${inboxTriageCount}</span>
                </div>
              </div>
              <button type="button" class="btn btn-xs btn-outline" data-ov-open-triage="${wbReadyCount > 0 ? 'ready_writeback' : 'inbox'}">打开工单台 →</button>
            </div>
            <div class="ov-panel-scroll">
              ${
                scopedTop.length || extraBugTasks.length
                  ? `<div class="ov-bug-list">${scopedTop.map(renderExtRow).join('')}${extraBugTasks.map(renderBoardBugRow).join('')}</div>`
                  : `<div class="ov-bug-empty">
                      <strong style="color:var(--ag-text-secondary);font-size:13px;">${hasConnections ? '当前范围暂无待处理外部工单' : '连接外部缺陷源以启用 AI 根因分析与闭环回写'}</strong>
                      <span>支持拉取截图缓存、Antigravity 只读源码根因分析、一键转看板修复及人工确认回写。</span>
                      <div style="display:flex;gap:8px;margin-top:4px;">
                        <button type="button" class="btn btn-xs btn-outline" data-ov-open-triage="inbox">进入外部工单</button>
                        <button type="button" class="btn btn-xs btn-outline" data-ov-create="外部 Bug">+ 登记外部 Bug</button>
                      </div>
                    </div>`
              }
            </div>
          </aside>`;
        };

        container.innerHTML = `
          <div class="overview-inner">
            <!-- Executive Pulse KPI Strip -->
            <div class="ov-kpi-grid">
              <button type="button" class="ov-kpi-card${kpiActive('done')}" data-ov-group="done" title="任务完成率（不含归档）">
                <div class="ov-kpi-head">
                  <span class="ov-kpi-label">交付进度</span>
                  <span class="ov-kpi-value">${donePct}</span>
                </div>
                <div class="ov-kpi-foot">
                  <div class="ov-kpi-meter"><div class="ov-kpi-meter-fill" style="width:${doneRatio}%"></div></div>
                  <span class="ov-kpi-sub">${doneCount}/${total} 已完成</span>
                </div>
              </button>
              <button type="button" class="ov-kpi-card${inProgressCount > 0 ? ' is-live' : ''}${kpiActive('running')}" data-ov-group="running">
                <div class="ov-kpi-head">
                  <span class="ov-kpi-label"><span>进行中</span>${inProgressCount > 0 ? '<span class="ov-kpi-dot is-info"></span>' : ''}</span>
                  <span class="ov-kpi-value">${inProgressCount}</span>
                </div>
                <span class="ov-kpi-sub">待处理 ${pendingCount} · 待确认 ${reviewCount}</span>
              </button>
              <button type="button" class="ov-kpi-card${attentionCount > 0 ? ' has-alert' : ''}${kpiActive('attention')}" data-ov-group="attention">
                <div class="ov-kpi-head">
                  <span class="ov-kpi-label"><span>待我协调</span>${attentionCount > 0 ? '<span class="ov-kpi-dot is-warn"></span>' : ''}</span>
                  <span class="ov-kpi-value">${attentionCount}</span>
                </div>
                <span class="ov-kpi-sub">协助 ${waitingHumanCount} · 方案 ${planPendingCount}</span>
              </button>
              <button type="button" class="ov-kpi-card${wbReadyCount > 0 ? ' has-writeback' : ''}${!hasConnections ? kpiActive(fourthKpiGroup) : ''}" ${
                hasConnections
                  ? `data-ov-open-triage="${wbReadyCount > 0 ? 'ready_writeback' : 'inbox'}"`
                  : `data-ov-group="${fourthKpiGroup}"`
              }>
                <div class="ov-kpi-head">
                  <span class="ov-kpi-label"><span>${hasConnections || boardBugTasks.length > 0 ? '外部工单与回写' : '未完成与工单'}</span>${wbReadyCount > 0 ? '<span class="ov-kpi-dot is-success"></span>' : ''}</span>
                  <span class="ov-kpi-value">${hasConnections || boardBugTasks.length > 0 ? triageKpiVal : openCount}</span>
                </div>
                <span class="ov-kpi-sub">${esc(triageKpiSub)}</span>
              </button>
            </div>

            <!-- Workspace Sub-Navigation -->
            <div class="ov-subnav-bar">
              <div class="ov-subnav-tabs" role="tablist" aria-label="总览分区">
                <button type="button" class="ov-subnav-btn${sec === 'plan' ? ' active' : ''}" data-ov-sec="plan">推进与闭环 <b id="ovSecPlanCount">${featureCount}</b></button>
                <button type="button" class="ov-subnav-btn${sec === 'queue' ? ' active' : ''}" data-ov-sec="queue">任务队列 <b>${openCount}</b></button>
                <button type="button" class="ov-subnav-btn${sec === 'modules' ? ' active' : ''}" data-ov-sec="modules">模块与分布 <b>${modules.length}</b></button>
                <button type="button" class="ov-subnav-btn${sec === 'all' ? ' active' : ''}" data-ov-sec="all">一屏全览</button>
              </div>
              ${
                hasFilters
                  ? `<div class="ov-filter-pill">
                       <span>已筛选 · 命中 ${total} 张任务</span>
                       <button type="button" class="btn btn-xs btn-outline" data-ov-clear-filters="1">清除筛选</button>
                     </div>`
                  : ''
              }
            </div>

            <div class="ov-stage${sec === 'all' ? ' is-all' : ''}">
              ${showPlan ? `<div class="ov-plan-command-grid">${renderFeatures()}${renderBugLoopCard()}</div>` : ''}
              ${showQueue ? renderOverviewQueue(tasks) : ''}

              ${
                showModules
                  ? `<div class="ov-modules-split">
              <!-- Module Progress Cards -->
              <section class="ov-panel ov-modules-panel">
                <div class="ov-panel-head ov-wrap">
                  <div class="ov-head-title-group">
                    <span class="ov-card-heading">模块总览</span>
                    <span class="col-count">${modules.length} 个模块</span>
                  </div>
                  <span class="ov-head-meta">点击进入看板或列表</span>
                </div>
                <div class="ov-panel-scroll ov-modules-body">
                ${
                  modules.length === 0
                    ? `<div class="col-empty" style="padding:32px 0;">当前筛选条件下暂无模块数据</div>`
                    : `<div class="ov-module-grid">
                        ${modules
                          .map((m) => {
                            const pct = m.total > 0 ? Math.round((m.done / m.total) * 100) : 0;
                            const allDone = m.total > 0 && m.done === m.total;
                            return `
                              <div class="ov-module-card" data-ov-drill-module="${esc(m.filterValue)}" data-ov-target="kanban">
                                <div class="ov-module-top">
                                  <div class="ov-module-name">
                                    <span class="module-pill" style="font-size:12px;padding:2px 9px;">${esc(m.label)}</span>
                                    <span style="font-size:12.5px;font-weight:500;color:var(--ag-text-tertiary);">${m.done}/${m.total}</span>
                                  </div>
                                  <span class="ov-module-pct ${allDone ? 'is-done' : ''}">${allDone ? '✓ 100%' : `${pct}%`}</span>
                                </div>
                                <div class="ov-seg-bar" title="已完成 ${m.done} · 待确认 ${m.review} · 进行中 ${m.inProgress} · 待处理 ${m.pending}">
                                  <div class="ov-seg-done" style="width:${(m.done / m.total) * 100}%"></div>
                                  <div class="ov-seg-review" style="width:${(m.review / m.total) * 100}%"></div>
                                  <div class="ov-seg-progress" style="width:${(m.inProgress / m.total) * 100}%"></div>
                                  <div class="ov-seg-pending" style="width:${(m.pending / m.total) * 100}%"></div>
                                </div>
                                <div class="ov-module-stats">
                                  ${m.done > 0 ? `<span class="ov-stat-dot"><span class="status-dot dot-done"></span>完成 ${m.done}</span>` : ''}
                                  ${m.review > 0 ? `<span class="ov-stat-dot"><span class="status-dot dot-review"></span>待确认 ${m.review}</span>` : ''}
                                  ${m.inProgress > 0 ? `<span class="ov-stat-dot"><span class="status-dot dot-in_progress"></span>进行中 ${m.inProgress}</span>` : ''}
                                  ${m.pending > 0 ? `<span class="ov-stat-dot"><span class="status-dot dot-pending"></span>待处理 ${m.pending}</span>` : ''}
                                  ${m.attention > 0 ? `<span class="tag tag-warn" style="padding:0 6px;">需关注 ${m.attention}</span>` : ''}
                                </div>
                                <div class="ov-module-foot">
                                  <span>更新于 ${fmtTime(m.lastUpdatedAt)}</span>
                                  <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">
                                    ${
                                      m.reviewIds.length > 0
                                        ? `<button type="button" class="btn btn-xs btn-primary" data-ov-complete-module="${esc(m.filterValue)}" data-ov-module-label="${esc(m.label)}" data-ov-review-ids="${esc(JSON.stringify(m.reviewIds))}" data-ov-ui-count="${m.reviewUi}" title="仅验收当前筛选中无已知阻塞的待确认任务">一键验收 (${m.reviewIds.length})</button>`
                                        : ''
                                    }
                                    <button type="button" class="btn btn-xs btn-outline" data-ov-drill-module="${esc(m.filterValue)}" data-ov-target="kanban">看板</button>
                                    <button type="button" class="btn btn-xs btn-outline" data-ov-drill-module="${esc(m.filterValue)}" data-ov-target="list">列表</button>
                                  </div>
                                </div>
                              </div>
                            `;
                          })
                          .join('')}
                      </div>`
                }
                </div>
              </section>

              <div class="ov-modules-aside">
                  <div class="ov-panel">
                    <div class="ov-panel-head">
                      <span class="ov-card-heading">领域标签分布</span>
                      <span class="ov-head-meta">点击筛选</span>
                    </div>
                    <div class="ov-panel-scroll ov-panel-body">
                      ${
                        tagList.length === 0
                          ? `<div style="padding:14px 10px;font-size:12.5px;color:var(--ag-text-tertiary);">暂无标签数据</div>`
                          : tagList
                              .map((tg) => {
                                const pct = tg.total > 0 ? Math.round((tg.done / tg.total) * 100) : 0;
                                const color = typeof getTagColorKey === 'function' ? getTagColorKey(tg.name) : 'slate';
                                const tc = tagColorAttrs(color);
                                return `
                                  <div class="ov-tag-row" data-ov-filter-tag="${esc(tg.name)}">
                                    <span class="dtag ${tc.cls}" style="${tc.style}min-width:78px;justify-content:center;"><span class="dtag-dot"></span><span>${esc(tg.name)}</span></span>
                                    <div class="ov-tag-bar-wrap"><div class="ov-tag-bar-fill" style="width:${pct}%;"></div></div>
                                    <span class="mono-id" style="font-size:12px;color:var(--ag-text-secondary);min-width:54px;text-align:right;">${tg.done}/${tg.total}</span>
                                  </div>
                                `;
                              })
                              .join('')
                      }
                    </div>
                  </div>

                  <div class="ov-panel">
                    <div class="ov-panel-head">
                      <span class="ov-card-heading">最近更新动态</span>
                    </div>
                    <div class="ov-panel-scroll ov-panel-body">
                      ${
                        recentTasks.length === 0
                          ? `<div style="padding:14px 10px;font-size:12.5px;color:var(--ag-text-tertiary);">暂无任务</div>`
                          : recentTasks
                              .map(
                                (t) => `
                              <div class="ov-task-row" data-open-task="${esc(t.id)}" data-open-tab="overview">
                                <div class="ov-task-row-main">
                                  <span class="issue-key" style="flex-shrink:0;">${esc(t.id)}</span>
                                  <span class="ov-task-row-title" title="${esc(t.title)}">${esc(t.title)}</span>
                                </div>
                                <span style="font-size:11.5px;color:var(--ag-text-tertiary);flex-shrink:0;">${fmtTime(t.updatedAt)}</span>
                              </div>
                            `
                              )
                              .join('')
                      }
                    </div>
                  </div>
              </div>
            </div>`
                  : ''
              }
            </div>

          </div>
        `;
      }

