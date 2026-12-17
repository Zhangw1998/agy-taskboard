      /* =====================================================================
         External Issue Triage Workbench & Pluggable Connectors (Product UI)
         ===================================================================== */
      const triageAttachmentDataCache = new Map();
      let triageLoadToken = 0;
      let triageNoteSaveTimer = null;
      let triageSearchTimer = null;

      const CAPABILITY_LABELS = {
        test: '连通测试',
        projects: '项目列表',
        sync: '增量同步',
        hydrate: '完整详情',
        attachments: '截图缓存',
        users: '成员列表',
        status_map: '状态映射',
        writeback: '人工回写',
      };

      const MORE_STAGE_KEYS = ['synced', 'ignored', 'all'];
      const STAGE_LABELS = {
        inbox: '待处理',
        in_progress: '处理中',
        ready_writeback: '待回写',
        synced: '已完结',
        ignored: '已忽略',
        all: '全部',
      };

      function getSavedTriageQueueWidth() {
        try {
          const raw = Number(localStorage.getItem('tb_triage_queue_w'));
          if (Number.isFinite(raw) && raw >= 280 && raw <= 540) return raw;
        } catch {}
        return 388;
      }

      function saveTriageQueueWidth(w) {
        try {
          localStorage.setItem('tb_triage_queue_w', String(Math.round(w)));
        } catch {}
      }

      function shortExternalKey(key) {
        const s = String(key || '').trim();
        return s.length > 9 ? s.slice(-7) : s;
      }

      function getCurrentTriageCounts() {
        const sum = state.triageSummary;
        if (!sum) return { inbox: 0, in_progress: 0, ready_writeback: 0, synced: 0, ignored: 0, total: 0 };
        if (state.selectedProject && state.selectedProject !== '__ALL__') {
          return (
            sum.byWorkspace?.[state.selectedProject] || {
              inbox: 0,
              in_progress: 0,
              ready_writeback: 0,
              synced: 0,
              ignored: 0,
              total: 0,
            }
          );
        }
        return sum.counts || { inbox: 0, in_progress: 0, ready_writeback: 0, synced: 0, ignored: 0, total: 0 };
      }

      function updateTriageBadges() {
        const tabBadge = document.getElementById('triageTabBadge');
        if (tabBadge) {
          const c = getCurrentTriageCounts();
          const hasWb = (c.ready_writeback || 0) > 0;
          const n = hasWb ? c.ready_writeback : c.inbox || 0;
          tabBadge.classList.toggle('hidden', n <= 0);
          tabBadge.classList.toggle('has-writeback', hasWb);
          tabBadge.textContent = String(n);
          tabBadge.title = hasWb ? `${c.ready_writeback} 条待回写远端` : `${c.inbox || 0} 条待处理外部工单`;
        }
        const connBadge = document.getElementById('settingsNavConnBadge');
        if (connBadge) {
          const n = Number(state.triageSummary?.connectionsTotal || state.triage.connections.length || 0);
          connBadge.classList.toggle('hidden', n <= 0);
          connBadge.textContent = String(n);
        }
      }

      function formatShortTime(ts) {
        if (!ts) return '尚未同步';
        const d = new Date(Number(ts));
        if (Number.isNaN(d.getTime())) return String(ts);
        const pad = (n) => String(n).padStart(2, '0');
        return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      }

      async function loadConnectorsCatalog(workspacePath = '') {
        try {
          const res = await callUiAction('connectors_list', {
            workspacePath: workspacePath && workspacePath !== '__ALL__' ? workspacePath : '',
          });
          state.triage.connectorsDir = res.connectorsDir || '';
          state.triage.plugins = res.plugins || [];
          state.triage.pluginErrors = res.pluginErrors || [];
          state.triage.connections = res.connections || [];
          state.triage.connectorsLoaded = true;
          updateTriageBadges();
        } catch (err) {
          showToast(err.message || '加载外部连接器失败');
        }
      }

      async function loadTriageInbox({ silent = false, keepSelection = true } = {}) {
        const token = ++triageLoadToken;
        if (!silent) {
          state.triage.loading = true;
          renderTriageView({ partial: true });
        }
        try {
          const ws = state.selectedProject && state.selectedProject !== '__ALL__' ? state.selectedProject : '';
          const res = await callUiAction('triage_list', {
            workspacePath: ws,
            connectionId: state.triage.connectionFilter || '',
            stage: state.triage.stage || 'inbox',
            search: state.triage.search || '',
            severity: state.triage.severityFilter || '',
            remoteStatus: state.triage.remoteStatusFilter || '',
            assignee: state.triage.assigneeFilter || '',
            sort: state.triage.sort || 'modified_desc',
            keepItemId: keepSelection ? state.triage.selectedItemId || '' : '',
          });
          if (token !== triageLoadToken) return;
          state.triage.items = res.items || [];
          state.triage.counts = res.counts || { inbox: 0, in_progress: 0, ready_writeback: 0, synced: 0, ignored: 0, total: 0 };
          state.triage.facets = res.facets || { severities: [], remoteStatuses: [], assignees: [] };
          state.triage.connectorsDir = res.connectorsDir || state.triage.connectorsDir;
          state.triage.plugins = res.plugins || state.triage.plugins;
          state.triage.pluginErrors = res.pluginErrors || [];
          state.triage.connections = res.connections || [];
          state.triage.connectorsLoaded = true;
          state.triage.loaded = true;
          if (res.triageSummary) state.triageSummary = res.triageSummary;

          const existingIds = new Set(state.triage.items.map((i) => i.id));
          for (const id of [...state.triage.selectedIds]) {
            if (!existingIds.has(id)) state.triage.selectedIds.delete(id);
          }

          if (!keepSelection || !existingIds.has(state.triage.selectedItemId)) {
            state.triage.selectedItemId = state.triage.items[0]?.id || '';
            state.triage.activeDetail = null;
            state.triage.noteDrawerOpen = false;
            state.triage.noteSaveState = '';
            if (!state.triage.selectedItemId) state.triage.narrowDetailOpen = false;
          }
        } catch (err) {
          if (!silent) showToast(err.message || '加载外部工单失败');
        } finally {
          if (token === triageLoadToken) {
            state.triage.loading = false;
            updateTriageBadges();
            renderTriageView({ partial: true });
            if (
              state.triage.selectedItemId &&
              (!state.triage.activeDetail || state.triage.activeDetail.item?.id !== state.triage.selectedItemId)
            ) {
              loadTriageItemDetail(state.triage.selectedItemId, { hydrate: true, force: false, silent: true });
            }
          }
        }
      }

      async function loadTriageItemDetail(itemId, { hydrate = true, force = false, silent = false } = {}) {
        if (!itemId) {
          state.triage.activeDetail = null;
          renderTriageDetailPane();
          return;
        }
        state.triage.detailLoading = true;
        if (!silent) renderTriageDetailPane();
        try {
          const detail = await callUiAction('triage_detail', { itemId, hydrate, force });
          if (state.triage.selectedItemId !== itemId) return;
          state.triage.activeDetail = detail;
          const idx = state.triage.items.findIndex((x) => x.id === itemId);
          if (idx >= 0 && detail.item) {
            state.triage.items[idx] = { ...state.triage.items[idx], ...detail.item };
          }
        } catch (err) {
          if (!silent) showToast(err.message || '加载工单详情失败');
        } finally {
          state.triage.detailLoading = false;
          renderTriageQueueList();
          renderTriageDetailPane();
          preloadTriageAttachmentThumbs(state.triage.activeDetail);
        }
      }

      async function preloadTriageAttachmentThumbs(detail) {
        if (!detail || !Array.isArray(detail.attachments)) return;
        const images = detail.attachments.filter((a) => a.status === 'cached' && a.isImage);
        for (const att of images) {
          if (triageAttachmentDataCache.has(att.id)) continue;
          try {
            const res = await callUiAction('triage_read_attachment', { attachmentId: att.id });
            if (res?.attachment?.dataUrl) {
              triageAttachmentDataCache.set(att.id, res.attachment);
              const imgEl = document.querySelector(`img[data-triage-att-img="${CSS.escape(att.id)}"]`);
              if (imgEl) {
                imgEl.src = res.attachment.dataUrl;
                imgEl.classList.remove('hidden');
                const ph = imgEl.parentElement?.querySelector('.triage-shot-skeleton');
                if (ph) ph.remove();
              }
            }
          } catch {}
        }
      }

      function openTriageAttachmentLightbox(attachmentId) {
        const detail = state.triage.activeDetail;
        if (!detail) return;
        const cachedImgs = (detail.attachments || [])
          .filter((a) => a.status === 'cached' && a.isImage)
          .map((a) => {
            const loaded = triageAttachmentDataCache.get(a.id);
            return {
              id: a.id,
              key: `triage:${a.id}`,
              label: a.name || '工单截图',
              path: a.localPath || a.sourceUrl || '',
              category: 'device',
              dataUrl: loaded?.dataUrl || '',
            };
          })
          .filter((x) => x.dataUrl);
        if (!cachedImgs.length) return showToast('截图正在加载中，请稍候');
        const startIdx = Math.max(0, cachedImgs.findIndex((x) => x.id === attachmentId));
        state.lightboxItems = cachedImgs;
        state.lightboxIndex = startIdx;
        const body = document.getElementById('lightboxBody');
        if (body) body.classList.remove('zoom-actual');
        const zoomBtn = document.getElementById('lightboxZoomToggleBtn');
        if (zoomBtn) zoomBtn.textContent = '1:1 原图';
        if (typeof renderLightboxCurrent === 'function') {
          renderLightboxCurrent();
          document.getElementById('artifactLightboxBackdrop')?.classList.remove('hidden');
        }
      }

      function ensureTriageLoaded() {
        if (!state.triage.loaded && !state.triage.loading) {
          loadTriageInbox({ silent: false, keepSelection: true });
        } else {
          renderTriageView({ partial: true });
        }
      }

      function getTriagePopoverFilterCount() {
        return (
          (state.triage.severityFilter ? 1 : 0) +
          (state.triage.remoteStatusFilter ? 1 : 0) +
          (state.triage.assigneeFilter ? 1 : 0)
        );
      }

      /* ---------------------------------------------------------------------
         Workbench Shell + Partial Subtree Renders (No Input Blur / Scroll Jump)
         --------------------------------------------------------------------- */
      function ensureTriageWorkbenchShell() {
        const root = document.getElementById('triageView');
        if (!root) return null;
        if (root.querySelector('#triageSplitShell')) return root;

        const queueW = getSavedTriageQueueWidth();
        root.innerHTML = `
          <div class="triage-bar" id="triageTopBar">
            <div class="triage-bar-left">
              <select id="triageConnSelect" class="ag-select triage-conn-select" title="切换外部连接"></select>
              <div class="triage-search-box">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <circle cx="11" cy="11" r="8"></circle>
                  <path d="m21 21-4.3-4.3"></path>
                </svg>
                <input id="triageSearchInput" type="text" class="ag-input triage-search-input" placeholder="搜索标题 / #单号 / 模块 / 人员" />
                <button type="button" id="triageSearchClearBtn" class="triage-search-clear hidden" title="清空搜索">×</button>
              </div>
              <div class="triage-pop-wrap" id="triageFilterPopWrap">
                <button type="button" id="triageFilterTrigger" class="filter-trigger-btn" title="更多筛选条件">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="width:13.5px;height:13.5px;">
                    <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"></polygon>
                  </svg>
                  <span>筛选</span>
                  <span id="triageFilterCountBadge" class="filter-count-badge hidden">0</span>
                </button>
                <div id="triageFilterPopover" class="triage-popover hidden"></div>
              </div>
              <span id="triageHitSummary" class="triage-hit-label hidden"></span>
            </div>
            <div class="triage-bar-right" id="triageBarRight"></div>
          </div>
          <div class="triage-split" id="triageSplitShell">
            <aside class="triage-queue-pane" id="triageQueuePane" style="--triage-queue-w:${queueW}px;">
              <div class="triage-stage-bar" id="triageStageBar"></div>
              <div class="triage-queue-subbar" id="triageQueueSubbar"></div>
              <div class="triage-queue-list" id="triageQueueList"></div>
              <div id="triageBatchDockSlot"></div>
            </aside>
            <div class="triage-resizer" id="triageResizer" title="拖动调整队列宽度"></div>
            <section class="triage-detail-pane" id="triageDetailPane"></section>
          </div>
        `;
        return root;
      }

      function renderTriageTopBarControls() {
        const conns = state.triage.connections || [];
        const connSel = document.getElementById('triageConnSelect');
        if (connSel && document.activeElement !== connSel) {
          connSel.innerHTML =
            `<option value="">全部连接 (${conns.length})</option>` +
            conns
              .map(
                (c) =>
                  `<option value="${esc(c.id)}" ${c.id === state.triage.connectionFilter ? 'selected' : ''}>${esc(c.name)}</option>`
              )
              .join('');
          connSel.value = state.triage.connectionFilter || '';
        }

        const searchInput = document.getElementById('triageSearchInput');
        if (searchInput && document.activeElement !== searchInput && searchInput.value !== (state.triage.search || '')) {
          searchInput.value = state.triage.search || '';
        }
        document.getElementById('triageSearchClearBtn')?.classList.toggle('hidden', !state.triage.search);

        const filterCnt = getTriagePopoverFilterCount();
        const filterBtn = document.getElementById('triageFilterTrigger');
        const filterBadge = document.getElementById('triageFilterCountBadge');
        if (filterBtn) filterBtn.classList.toggle('has-active', filterCnt > 0 || Boolean(state.triage.filterPopOpen));
        if (filterBadge) {
          filterBadge.classList.toggle('hidden', filterCnt === 0);
          filterBadge.textContent = String(filterCnt);
        }

        const popEl = document.getElementById('triageFilterPopover');
        if (popEl) {
          popEl.classList.toggle('hidden', !state.triage.filterPopOpen);
          if (state.triage.filterPopOpen) {
            const facets = state.triage.facets || { severities: [], remoteStatuses: [], assignees: [] };
            popEl.innerHTML = `
              <div class="triage-popover-grid">
                <div class="triage-popover-field">
                  <label>严重程度</label>
                  <select id="triageSeverityFilter" class="ag-select">
                    <option value="">全部</option>
                    ${facets.severities.map((v) => `<option value="${esc(v)}" ${state.triage.severityFilter === v ? 'selected' : ''}>${esc(v)}</option>`).join('')}
                  </select>
                </div>
                <div class="triage-popover-field">
                  <label>远端状态</label>
                  <select id="triageRemoteStatusFilter" class="ag-select">
                    <option value="">全部</option>
                    ${facets.remoteStatuses.map((s) => `<option value="${esc(s.value)}" ${state.triage.remoteStatusFilter === s.value ? 'selected' : ''}>${esc(s.label)}</option>`).join('')}
                  </select>
                </div>
                <div class="triage-popover-field" style="grid-column:1 / -1;">
                  <label>经办人</label>
                  <select id="triageAssigneeFilter" class="ag-select">
                    <option value="">全部经办人</option>
                    ${facets.assignees.map((v) => `<option value="${esc(v)}" ${state.triage.assigneeFilter === v ? 'selected' : ''}>${esc(v)}</option>`).join('')}
                  </select>
                </div>
              </div>
              <div class="triage-popover-foot">
                <span style="font-size:11.5px;color:var(--ag-text-tertiary);">命中 ${state.triage.counts?.total || 0} 条</span>
                <button type="button" class="btn btn-xs btn-ghost-link" data-triage-action="reset_filters">重置筛选</button>
              </div>
            `;
          }
        }

        const hitEl = document.getElementById('triageHitSummary');
        const hasAnyFilter = Boolean((state.triage.search || '').trim() || filterCnt > 0);
        if (hitEl) {
          hitEl.classList.toggle('hidden', !hasAnyFilter);
          if (hasAnyFilter) {
            hitEl.innerHTML = `命中 <strong>${state.triage.counts?.total || 0}</strong> 条 <button type="button" class="btn btn-xs btn-ghost-link" data-triage-action="reset_filters" style="padding:0 3px;">清空</button>`;
          }
        }

        const activeConn = state.triage.connectionFilter
          ? conns.find((c) => c.id === state.triage.connectionFilter)
          : conns.length === 1
            ? conns[0]
            : null;
        const barRight = document.getElementById('triageBarRight');
        if (barRight) {
          const dotClass = state.triage.syncing
            ? 'is-syncing'
            : activeConn?.lastSyncError
              ? 'is-error'
              : activeConn?.lastSyncAt
                ? ''
                : 'is-idle';
          const syncText = state.triage.syncing
            ? '正在同步…'
            : activeConn?.lastSyncError
              ? '同步异常'
              : activeConn
                ? formatShortTime(activeConn.lastSyncAt)
                : `${conns.length} 个连接`;

          barRight.innerHTML = `
            <span class="triage-sync-meta" title="${esc(activeConn?.lastSyncError || '最近同步时间')}">
              <span class="triage-sync-dot ${dotClass}"></span>
              <span>${esc(syncText)}</span>
            </span>
            <div class="triage-pop-wrap">
              <div style="display:inline-flex;align-items:center;">
                <button type="button" class="btn btn-xs btn-outline" style="border-radius:6px 0 0 6px;border-right:none;height:29px;padding:0 10px;" data-triage-action="sync_now" ${state.triage.syncing ? 'disabled' : ''}>
                  ↻ 同步
                </button>
                <button type="button" class="btn btn-xs btn-outline" style="border-radius:0 6px 6px 0;height:29px;padding:0 6px;" data-triage-action="toggle_sync_menu" ${state.triage.syncing ? 'disabled' : ''} title="更多同步选项">▾</button>
              </div>
              <div class="triage-popover align-right ${state.triage.syncMenuOpen ? '' : 'hidden'}">
                <button type="button" class="triage-menu-item" data-triage-action="sync_now"><span>增量同步</span><span style="font-size:11px;color:var(--ag-text-tertiary);">默认</span></button>
                <button type="button" class="triage-menu-item" data-triage-action="sync_full"><span>全量校准</span><span style="font-size:11px;color:var(--ag-text-tertiary);">重置游标</span></button>
              </div>
            </div>
            <button type="button" class="btn btn-xs btn-outline" style="height:29px;padding:0 10px;" data-triage-action="open_connectors_settings" title="管理外部连接器与定时同步">
              连接器
            </button>
          `;
        }
      }

      function renderTriageStageBar() {
        const bar = document.getElementById('triageStageBar');
        if (!bar) return;
        const counts = state.triage.counts || { inbox: 0, in_progress: 0, ready_writeback: 0, synced: 0, ignored: 0, total: 0 };
        const curStage = state.triage.stage || 'inbox';
        const isMoreActive = MORE_STAGE_KEYS.includes(curStage);
        const moreLabel = isMoreActive ? STAGE_LABELS[curStage] : '更多';
        const moreCount = isMoreActive
          ? curStage === 'all'
            ? counts.total || 0
            : counts[curStage] || 0
          : (counts.synced || 0) + (counts.ignored || 0);

        bar.innerHTML = `
          <button type="button" class="triage-stage-tab ${curStage === 'inbox' ? 'active' : ''}" data-triage-stage="inbox">
            <span>待处理</span><span class="triage-stage-cnt">${counts.inbox || 0}</span>
          </button>
          <button type="button" class="triage-stage-tab ${curStage === 'in_progress' ? 'active' : ''}" data-triage-stage="in_progress">
            <span>处理中</span><span class="triage-stage-cnt">${counts.in_progress || 0}</span>
          </button>
          <button type="button" class="triage-stage-tab ${curStage === 'ready_writeback' ? 'active' : ''} ${(counts.ready_writeback || 0) > 0 ? 'has-writeback' : ''}" data-triage-stage="ready_writeback">
            <span>待回写</span><span class="triage-stage-cnt">${counts.ready_writeback || 0}</span>
          </button>
          <div class="triage-pop-wrap" style="margin-left:auto;">
            <button type="button" class="triage-stage-tab ${isMoreActive ? 'active' : ''}" data-triage-action="toggle_more_stage">
              <span>${moreLabel}</span>
              ${moreCount > 0 ? `<span class="triage-stage-cnt">${moreCount}</span>` : ''}
              <span style="font-size:10px;opacity:0.7;">▾</span>
            </button>
            <div class="triage-popover align-right ${state.triage.moreStageOpen ? '' : 'hidden'}">
              <button type="button" class="triage-menu-item ${curStage === 'synced' ? 'active' : ''}" data-triage-stage="synced"><span>已完结</span><span>${counts.synced || 0}</span></button>
              <button type="button" class="triage-menu-item ${curStage === 'ignored' ? 'active' : ''}" data-triage-stage="ignored"><span>已忽略</span><span>${counts.ignored || 0}</span></button>
              <button type="button" class="triage-menu-item ${curStage === 'all' ? 'active' : ''}" data-triage-stage="all"><span>全部工单</span><span>${counts.total || 0}</span></button>
            </div>
          </div>
        `;
      }

      function renderTriageQueueList() {
        const subbar = document.getElementById('triageQueueSubbar');
        const listEl = document.getElementById('triageQueueList');
        const dockSlot = document.getElementById('triageBatchDockSlot');
        if (!listEl) return;

        const items = state.triage.items || [];
        const savedScrollTop = listEl.scrollTop;

        if (subbar) {
          subbar.innerHTML = `
            <span>${items.length} 条工单</span>
            <div class="triage-queue-subbar-right">
              <select id="triageSortSelect" class="triage-inline-select" title="排序方式">
                <option value="modified_desc" ${state.triage.sort === 'modified_desc' ? 'selected' : ''}>最近更新</option>
                <option value="created_desc" ${state.triage.sort === 'created_desc' ? 'selected' : ''}>最近创建</option>
                <option value="updated_desc" ${state.triage.sort === 'updated_desc' ? 'selected' : ''}>本地活动</option>
                <option value="key_asc" ${state.triage.sort === 'key_asc' ? 'selected' : ''}>单号正序</option>
              </select>
              <button type="button" class="btn btn-xs ${state.triage.batchMode ? 'btn-primary' : 'btn-ghost-link'}" data-triage-action="toggle_batch" style="height:22px;padding:0 7px;">
                ${state.triage.batchMode ? '完成批量' : '批量'}
              </button>
            </div>
          `;
        }

        const riskClassOf = (it) => {
          const r = it.diagnosis?.riskLevel || '';
          if (r === 'high' || /fatal|critical|严重|致命|高/i.test(it.severity || '')) return 'risk-high';
          if (r === 'low') return 'risk-low';
          if (r === 'medium') return 'risk-medium';
          return '';
        };

        const remoteToneOf = (status) => {
          const s = String(status || '').trim().toLowerCase();
          if (/resolved|verified|closed|done/.test(s)) return 'tone-done';
          if (/progress|fixing|doing|developing/.test(s)) return 'tone-progress';
          if (/new|open|reopen/.test(s)) return 'tone-open';
          return '';
        };

        const formatCompactCardTime = (rawTime, fallbackTs) => {
          const str = String(rawTime || '').trim();
          const parsed = str ? new Date(str.replace(' ', 'T')) : new Date(Number(fallbackTs || 0));
          if (!Number.isNaN(parsed.getTime()) && parsed.getTime() > 0) {
            const now = new Date();
            const pad = (n) => String(n).padStart(2, '0');
            const sameDay =
              parsed.getFullYear() === now.getFullYear() &&
              parsed.getMonth() === now.getMonth() &&
              parsed.getDate() === now.getDate();
            if (sameDay) return `今天 ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
            const diffDays = Math.floor((now.setHours(0, 0, 0, 0) - new Date(parsed).setHours(0, 0, 0, 0)) / 86_400_000);
            if (diffDays === 1) return `昨天 ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
            return `${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`;
          }
          return str ? str.slice(5, 16) : formatShortTime(fallbackTs);
        };

        if (items.length === 0) {
          listEl.innerHTML = `<div class="triage-empty-pane" style="padding:48px 16px;">${
            state.triage.loading ? '正在加载外部工单…' : '当前阶段下没有外部工单'
          }</div>`;
        } else {
          listEl.innerHTML = items
            .map((it) => {
              const isSel = it.id === state.triage.selectedItemId;
              const isChecked = state.triage.selectedIds.has(it.id);
              const isReceded = it.effectiveStage === 'synced' || it.effectiveStage === 'ignored';
              const diag = it.diagnosis;
              const shortKey = shortExternalKey(it.externalKey);
              const timeStr = formatCompactCardTime(it.remoteModifiedAt || it.remoteCreatedAt, it.updatedAt);
              const ownerStr = it.assignee || it.reporter || '';
              const showLocalPill = it.stageLabel && it.stageLabel !== '未诊断';
              return `
                <div class="triage-row ${isSel ? 'selected' : ''} ${isChecked ? 'checked' : ''} ${isReceded ? 'is-receded' : ''}" data-triage-select-id="${esc(it.id)}" tabindex="0">
                  ${
                    state.triage.batchMode
                      ? `<input type="checkbox" class="triage-row-check" data-triage-check-id="${esc(it.id)}" ${isChecked ? 'checked' : ''} />`
                      : ''
                  }
                  <div class="triage-row-body">
                    <div class="triage-row-head">
                      <div class="triage-row-ident">
                        <span class="triage-row-dot ${riskClassOf(it)}" title="${esc(it.severity || '普通')}"></span>
                        <span class="triage-row-key">#${esc(shortKey)}</span>
                        ${it.module ? `<span class="triage-row-mod" title="${esc(it.module)}">· ${esc(it.module)}</span>` : ''}
                      </div>
                      <div class="triage-row-statuses">
                        ${
                          it.remoteStatusLabel
                            ? `<span class="triage-remote-pill ${remoteToneOf(it.remoteStatus)}" title="远端状态：${esc(it.remoteStatusLabel)}">${esc(it.remoteStatusLabel)}</span>`
                            : ''
                        }
                        ${
                          showLocalPill
                            ? `<span class="triage-stage-pill stage-${esc(it.effectiveStage)}">${esc(it.stageLabel)}</span>`
                            : ''
                        }
                      </div>
                    </div>
                    <div class="triage-row-title" title="${esc(it.title)}">${esc(it.title)}</div>
                    <div class="triage-row-foot">
                      <div class="triage-row-meta">
                        ${ownerStr ? `<span class="triage-row-meta-owner" title="${esc(ownerStr)}">${esc(ownerStr)}</span><span>·</span>` : ''}
                        <span>${esc(timeStr)}</span>
                        ${
                          it.attachmentCount > 0
                            ? `<span class="triage-row-img-cnt" title="${it.attachmentCount} 张截图/附件">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><path d="m21 15-5-5L5 21"></path></svg>
                                <span>${it.attachmentCount}</span>
                              </span>`
                            : ''
                        }
                      </div>
                      <div class="triage-row-signals">
                        ${diag?.manualReview ? `<span class="triage-row-tag is-warn">需复核</span>` : diag ? `<span class="triage-row-tag">AI ${diag.confidence}%</span>` : ''}
                        ${it.linkedTaskId ? `<span class="triage-row-tag is-task" data-triage-open-task="${esc(it.linkedTaskId)}" title="打开关联看板任务">${esc(it.linkedTaskId)}</span>` : ''}
                      </div>
                    </div>
                  </div>
                </div>
              `;
            })
            .join('');
          listEl.scrollTop = savedScrollTop;
        }

        if (dockSlot) {
          const selCount = state.triage.selectedIds.size;
          if (state.triage.batchMode && selCount > 0) {
            dockSlot.innerHTML = `
              <div class="triage-batch-dock">
                <div style="display:flex;align-items:center;gap:6px;">
                  <span style="font-size:12px;font-weight:620;color:var(--ag-text-primary);">已选 ${selCount} 条</span>
                  <button type="button" class="btn btn-xs btn-ghost-link" data-triage-action="toggle_select_all" style="padding:0 4px;">
                    ${selCount === items.length ? '取消全选' : '全选'}
                  </button>
                </div>
                <div style="display:flex;align-items:center;gap:5px;">
                  <button type="button" class="btn btn-xs btn-outline" data-triage-action="batch_diagnose">AI 分析</button>
                  <button type="button" class="btn btn-xs btn-primary" data-triage-action="batch_promote">合并修复</button>
                  <button type="button" class="btn btn-xs btn-writeback-cta" data-triage-action="batch_writeback">回写</button>
                </div>
              </div>
            `;
          } else {
            dockSlot.innerHTML = '';
          }
        }
      }

      function renderTriageDetailPane() {
        const pane = document.getElementById('triageDetailPane');
        if (!pane) return;

        const items = state.triage.items || [];
        const detail = state.triage.activeDetail;
        const item =
          detail?.item && detail.item.id === state.triage.selectedItemId
            ? detail.item
            : items.find((i) => i.id === state.triage.selectedItemId) || null;

        if (!item) {
          pane.innerHTML = `<div class="triage-empty-pane">
            <div style="font-size:14px;font-weight:580;color:var(--ag-text-secondary);">${
              state.triage.detailLoading ? '正在加载工单详情…' : '选择左侧外部工单查看详情与操作'
            }</div>
            <div style="font-size:12px;">支持键盘 ↑ / ↓ 快速切换，点击截图可 1:1 放大预览</div>
          </div>`;
          return;
        }

        const d = detail?.item?.id === item.id ? detail : null;
        const diag = item.diagnosis;
        const attachments = d?.attachments || [];
        const hasDesc = Boolean(String(item.descriptionClean || '').trim());
        const hasShots = attachments.length > 0 || (item.attachmentCount > 0 && state.triage.detailLoading);
        const noteText =
          state.triage.noteDraftItemId === item.id && state.triage.noteDraftText !== undefined
            ? state.triage.noteDraftText
            : item.repairNote || '';
        const hasNote = Boolean(noteText.trim());

        const stageTone =
          item.effectiveStage === 'ready_writeback'
            ? 'tone-success'
            : item.effectiveStage === 'in_progress'
              ? 'tone-info'
              : diag?.manualReview
                ? 'tone-warn'
                : '';

        const renderShots = () => {
          if (attachments.length === 0 && item.attachmentCount > 0) {
            return Array.from({ length: Math.min(3, item.attachmentCount) })
              .map(() => `<div class="triage-shot-tile"><span class="triage-shot-skeleton">正在缓存截图…</span></div>`)
              .join('');
          }
          return attachments
            .map((att) => {
              const cached = triageAttachmentDataCache.get(att.id);
              if (att.status === 'cached' && att.isImage) {
                return `
                  <div class="triage-shot-tile" data-triage-preview-att="${esc(att.id)}" title="点击放大查看 · ${esc(att.name)}">
                    <img data-triage-att-img="${esc(att.id)}" src="${cached?.dataUrl || ''}" class="${cached?.dataUrl ? '' : 'hidden'}" alt="${esc(att.name)}" />
                    ${cached?.dataUrl ? '' : '<span class="triage-shot-skeleton">加载中…</span>'}
                    <span class="triage-shot-caption">${esc(att.name)}</span>
                  </div>
                `;
              }
              return `
                <div class="triage-shot-tile" title="${esc(att.error || att.name)}">
                  <span class="triage-shot-skeleton">${att.status === 'failed' ? '下载失败' : '非图片附件'}<br/>${esc(att.name)}</span>
                </div>
              `;
            })
            .join('');
        };

        const confLevel = diag ? (diag.confidence >= 75 ? '' : diag.confidence >= 55 ? 'is-mid' : 'is-low') : '';
        const isReadyOrSynced = item.effectiveStage === 'ready_writeback' || item.effectiveStage === 'synced';

        const curIdx = items.findIndex((i) => i.id === item.id);
        const hasPrev = curIdx > 0;
        const hasNext = curIdx >= 0 && curIdx < items.length - 1;

        pane.innerHTML = `
          <div class="triage-mobile-nav">
            <button type="button" class="btn btn-xs btn-outline" data-triage-action="back_to_list">← 返回工单列表</button>
            <span class="triage-mobile-nav-pos">${curIdx >= 0 ? `${curIdx + 1} / ${items.length}` : ''}</span>
            <div style="display:inline-flex;gap:5px;">
              <button type="button" class="btn btn-xs btn-outline" data-triage-action="step_item" data-step="-1" ${hasPrev ? '' : 'disabled'} title="上一条工单">↑</button>
              <button type="button" class="btn btn-xs btn-outline" data-triage-action="step_item" data-step="1" ${hasNext ? '' : 'disabled'} title="下一条工单">↓</button>
            </div>
          </div>
          <div class="triage-detail-scroll">
            <div class="triage-detail-head">
              <div class="triage-detail-head-top">
                <h2 class="triage-detail-title">
                  <button type="button" class="triage-id-chip" data-triage-action="copy_ext_key" data-ext-key="${esc(item.externalKey)}" title="点击复制完整单号 #${esc(item.externalKey)}">#${esc(shortExternalKey(item.externalKey))}</button>${esc(item.title)}
                </h2>
                <div class="triage-head-actions">
                  ${
                    item.externalUrl
                      ? `<button type="button" class="btn btn-xs btn-outline" data-triage-action="open_external_url" data-url="${esc(item.externalUrl)}" title="在系统浏览器打开原单">原单 ↗</button>`
                      : ''
                  }
                  <button type="button" class="btn btn-xs btn-outline" data-triage-action="hydrate_force" data-item-id="${esc(item.id)}" ${state.triage.detailLoading ? 'disabled' : ''} title="从远端重新拉取完整描述与截图">
                    ${state.triage.detailLoading ? '刷新中…' : '↻'}
                  </button>
                  <div class="triage-pop-wrap">
                    <button type="button" class="btn btn-xs btn-outline" data-triage-action="toggle_detail_more" title="更多操作">···</button>
                    <div class="triage-popover align-right ${state.triage.detailMoreOpen ? '' : 'hidden'}">
                      ${
                        !isReadyOrSynced
                          ? item.linkedTaskId
                            ? `<button type="button" class="triage-menu-item" data-triage-action="redispatch_choose_one" data-item-id="${esc(item.id)}">选择会话重新派发…</button>`
                            : `<button type="button" class="triage-menu-item" data-triage-action="promote_dispatch_choose_one" data-item-id="${esc(item.id)}">选择会话并派发修复…</button>`
                          : ''
                      }
                      ${
                        item.effectiveStage === 'ignored' || item.effectiveStage === 'synced'
                          ? `<button type="button" class="triage-menu-item" data-triage-action="reopen_local" data-item-id="${esc(item.id)}">移回待处理</button>`
                          : `<button type="button" class="triage-menu-item" data-triage-action="ignore_local" data-item-id="${esc(item.id)}">本地忽略</button>`
                      }
                      ${
                        item.effectiveStage !== 'ready_writeback' && item.effectiveStage !== 'synced'
                          ? `<button type="button" class="triage-menu-item" data-triage-action="mark_ready_writeback" data-item-id="${esc(item.id)}">标记为待回写</button>`
                          : ''
                      }
                      <button type="button" class="triage-menu-item" data-triage-action="open_writeback_modal" data-item-id="${esc(item.id)}">人工回写远端…</button>
                    </div>
                  </div>
                </div>
              </div>

              <div class="triage-dual-chips">
                <span class="triage-status-chip ${stageTone}">${esc(item.stageLabel)}</span>
                ${
                  item.remoteStatusLabel
                    ? `<span class="triage-status-chip">远端真实状态 · ${esc(item.remoteStatusLabel)}</span>`
                    : ''
                }
                ${
                  item.linkedTaskId
                    ? `<button type="button" class="triage-status-chip tone-info clickable" data-triage-open-task="${esc(item.linkedTaskId)}">看板任务 · ${esc(item.linkedTaskId)} (${esc(item.linkedTaskStatus || '')})</button>`
                    : ''
                }
                ${item.severity ? `<span class="triage-status-chip">严重度 · ${esc(item.severity)}</span>` : ''}
              </div>

              <div class="triage-meta-strip">
                <span>来源 <b>${esc(item.connectionName || item.pluginId)}</b></span>
                ${item.module ? `<span>模块 <b>${esc(item.module)}</b></span>` : ''}
                ${item.reporter ? `<span>报告人 <b>${esc(item.reporter)}</b></span>` : ''}
                ${item.assignee ? `<span>经办人 <b>${esc(item.assignee)}</b></span>` : ''}
                ${item.remoteModifiedAt ? `<span>远端更新 <b>${esc(item.remoteModifiedAt)}</b></span>` : ''}
              </div>
            </div>

            <div class="triage-card">
              <div class="triage-card-head">
                <span class="triage-card-title">原始单据与缓存截图</span>
                <span style="font-size:11.5px;color:var(--ag-text-tertiary);">${
                  item.isHydrated ? (attachments.length ? `已缓存 ${attachments.length} 个附件` : '已加载完整描述') : '正在加载完整详情…'
                }</span>
              </div>
              <div class="triage-card-body">
                ${
                  hasDesc && hasShots
                    ? `<div class="triage-source-grid">
                        <div class="triage-desc-text">${esc(item.descriptionClean)}</div>
                        <div class="triage-shots">${renderShots()}</div>
                      </div>`
                    : hasShots
                      ? `<div class="triage-shots wide">${renderShots()}</div>`
                      : `<div class="triage-desc-text ${hasDesc ? '' : 'is-empty'}">${esc(item.descriptionClean || '（原单无文字描述）')}</div>`
                }
              </div>
            </div>

            ${
              !diag && item.triageState === 'diagnosing'
                ? `<div class="triage-ai-empty">
                    <div style="display:flex;align-items:center;gap:10px;">
                      <span class="triage-sync-dot is-syncing"></span>
                      <div>
                        <div style="font-size:13px;font-weight:600;color:var(--ag-text-primary);">Antigravity 正在进行只读根因分析…</div>
                        <div style="font-size:12px;color:var(--ag-text-tertiary);margin-top:2px;">分析完成后会自动把根因、疑似源码路径与修复步骤回写到此处。</div>
                      </div>
                    </div>
                    <button type="button" class="btn btn-xs btn-outline" data-triage-action="cancel_diagnose" data-item-id="${esc(item.id)}" title="若分析会话已中断，可取消分析状态">取消分析</button>
                  </div>`
                : !diag
                  ? `<div class="triage-ai-empty">
                      <div>
                        <div style="font-size:13px;font-weight:600;color:var(--ag-text-primary);">尚未执行 AI 根因分析</div>
                        <div style="font-size:12px;color:var(--ag-text-tertiary);margin-top:2px;">复用 Antigravity 只读分析源码与本地截图，不改代码、不操作远端。</div>
                      </div>
                      <button type="button" class="btn btn-outline btn-sm" data-triage-action="diagnose_one" data-item-id="${esc(item.id)}">发起 AI 分析</button>
                    </div>`
                  : `<div class="triage-card">
                      <div class="triage-card-head">
                        <span class="triage-card-title">
                          <span>AI 根因分析</span>
                          <span class="triage-row-tag">${esc(diag.category)}</span>
                          <span class="triage-row-tag">${diag.fixTrack === 'slow' ? '跨模块 / 先确认方案' : '局部快速修复'}</span>
                        </span>
                        <div style="display:flex;align-items:center;gap:10px;">
                          <span class="triage-conf-bar" title="定位可信度">
                            <span>置信度 ${diag.confidence}%</span>
                            <span class="triage-conf-track"><span class="triage-conf-fill ${confLevel}" style="width:${diag.confidence}%;"></span></span>
                          </span>
                          ${
                            item.triageState === 'diagnosing'
                              ? `<button type="button" class="btn btn-xs btn-ghost-link" data-triage-action="cancel_diagnose" data-item-id="${esc(item.id)}">取消分析</button>`
                              : `<button type="button" class="btn btn-xs btn-ghost-link" data-triage-action="diagnose_one" data-item-id="${esc(item.id)}">重新分析</button>`
                          }
                        </div>
                      </div>
                      <div class="triage-card-body">
                        ${
                          item.triageState === 'diagnosing'
                            ? `<div class="triage-ai-live-banner">
                                <span style="display:inline-flex;align-items:center;gap:7px;"><span class="triage-sync-dot is-syncing"></span><span>Antigravity 正在重新执行只读根因分析… 以下为上次诊断结果</span></span>
                                <button type="button" class="btn btn-xs btn-outline" data-triage-action="cancel_diagnose" data-item-id="${esc(item.id)}">取消</button>
                              </div>`
                            : ''
                        }
                        ${
                          diag.manualReview
                            ? `<div class="triage-ai-alert">
                                <span>⚠</span>
                                <span><strong>建议人工复核：</strong>${esc(diag.manualReviewReason || '置信度偏低或缺少明确文件定位')}</span>
                              </div>`
                            : ''
                        }
                        <div style="font-size:13.5px;line-height:1.62;color:var(--ag-text-primary);">${esc(diag.rootCauseSummary || '—')}</div>
                        ${
                          Array.isArray(diag.suspectedFiles) && diag.suspectedFiles.length
                            ? `<div style="display:flex;flex-direction:column;gap:6px;">
                                <div style="display:flex;align-items:center;justify-content:space-between;">
                                  <span style="font-size:12px;font-weight:600;color:var(--ag-text-tertiary);">疑似源码位置</span>
                                  <button type="button" class="btn btn-xs btn-ghost-link" data-triage-action="append_suspected_files">追加到补充说明</button>
                                </div>
                                <div class="triage-file-chips">
                                  ${diag.suspectedFiles.map((f) => `<button type="button" class="triage-file-chip" data-triage-copy-path="${esc(f)}" title="点击复制路径">${esc(f)}</button>`).join('')}
                                </div>
                              </div>`
                            : ''
                        }
                        ${
                          Array.isArray(diag.fixSteps) && diag.fixSteps.length
                            ? `<div style="display:flex;flex-direction:column;gap:6px;">
                                <span style="font-size:12px;font-weight:600;color:var(--ag-text-tertiary);">建议修复步骤</span>
                                <ol class="triage-steps-list">
                                  ${diag.fixSteps.map((s, idx) => `<li><span class="triage-step-num">${idx + 1}</span><span>${esc(s)}</span></li>`).join('')}
                                </ol>
                              </div>`
                            : ''
                        }
                        ${
                          diag.verification
                            ? `<div style="font-size:12.5px;color:var(--ag-text-secondary);padding-top:6px;border-top:1px solid var(--ag-border-secondary);">
                                <strong style="color:var(--ag-text-primary);">建议验证：</strong>${esc(diag.verification)}
                              </div>`
                            : ''
                        }
                      </div>
                    </div>`
            }

            ${
              d?.linkedReport
                ? `<div class="triage-card">
                    <div class="triage-card-head">
                      <span class="triage-card-title">关联看板执行报告 · ${esc(item.linkedTaskId || '')}</span>
                      <button type="button" class="btn btn-xs btn-outline" data-triage-open-task="${esc(item.linkedTaskId || '')}">打开任务卡</button>
                    </div>
                    <div class="triage-card-body" style="font-size:13px;line-height:1.6;color:var(--ag-text-secondary);">
                      <div style="color:var(--ag-text-primary);">${esc(d.linkedReport.summary || '—')}</div>
                      ${d.linkedReport.verification ? `<div><strong>验证证据：</strong>${esc(d.linkedReport.verification)}</div>` : ''}
                      ${
                        Array.isArray(d.linkedReport.files) && d.linkedReport.files.length
                          ? `<div class="triage-file-chips">${d.linkedReport.files.map((f) => `<span class="triage-file-chip">${esc(f)}</span>`).join('')}</div>`
                          : ''
                      }
                    </div>
                  </div>`
                : ''
            }
          </div>

          <div class="triage-dock">
            <div class="triage-note-drawer ${state.triage.noteDrawerOpen ? '' : 'hidden'}" id="triageNoteDrawer">
              <div style="display:flex;align-items:center;justify-content:space-between;font-size:11.5px;color:var(--ag-text-tertiary);">
                <span>人工补充约束（转入看板与派发修复时自动附带）</span>
                <span id="triageNoteStateLabel">${
                  state.triage.noteSaveState === 'saving'
                    ? '保存中…'
                    : state.triage.noteSaveState === 'saved'
                      ? '已自动保存'
                      : state.triage.noteSaveState === 'dirty'
                        ? '待保存…'
                        : ''
                }</span>
              </div>
              <textarea id="triageRepairNoteInput" data-item-id="${esc(item.id)}" placeholder="补充复现路径、排查范围或禁止修改的约束…">${esc(noteText)}</textarea>
            </div>
            <div class="triage-dock-bar">
              <div class="triage-dock-left">
                <button type="button" class="triage-note-trigger" data-triage-action="toggle_note_drawer">
                  ${hasNote ? '<span class="triage-note-dot"></span>' : ''}
                  <span>${state.triage.noteDrawerOpen ? '收起补充说明' : hasNote ? '已写补充说明' : '补充说明'}</span>
                </button>
                ${
                  item.writebackAt
                    ? `<span style="font-size:12px;color:var(--ag-text-tertiary);">已于 ${formatShortTime(item.writebackAt)} 回写远端</span>`
                    : ''
                }
              </div>
              <div class="triage-dock-right">
                ${
                  isReadyOrSynced
                    ? `${
                        item.linkedTaskId
                          ? `<button type="button" class="btn btn-outline btn-sm" data-triage-open-task="${esc(item.linkedTaskId)}">查看看板任务</button>`
                          : ''
                      }
                      <button type="button" class="btn btn-sm btn-writeback-cta" data-triage-action="open_writeback_modal" data-item-id="${esc(item.id)}">
                        ${item.effectiveStage === 'synced' ? '再次回写远端' : '验收并回写远端'}
                      </button>`
                    : item.linkedTaskId
                      ? (() => {
                          const isInProg = item.linkedTaskStatus === 'in_progress';
                          const isDispatched = Boolean(
                            isInProg ||
                              item.linkedTaskDispatched ||
                              state.triage.dispatchedItemIds?.has(item.id)
                          );
                          const dispatchBtnHtml = isDispatched
                            ? `<button type="button" class="btn btn-outline btn-sm is-dispatched-btn" disabled title="${esc(
                                isInProg
                                  ? '任务正在修复中；如需换会话重派，请点右上角 ··· → 选择会话重新派发'
                                  : '已派发至会话等待 AI 领取；如需换会话重派，请点右上角 ··· → 选择会话重新派发'
                              )}"><span class="triage-dispatch-dot"></span>${isInProg ? '修复中…' : '已派发'}</button>`
                            : `<button type="button" class="btn btn-primary btn-sm" data-triage-action="promote_dispatch_one" data-item-id="${esc(item.id)}">派发修复</button>`;
                          return `<button type="button" class="btn btn-outline btn-sm" data-triage-open-task="${esc(item.linkedTaskId)}">查看 ${esc(item.linkedTaskId)}</button>
                            ${dispatchBtnHtml}
                            <button type="button" class="btn btn-sm btn-writeback-cta" data-triage-action="open_writeback_modal" data-item-id="${esc(item.id)}">回写远端</button>`;
                        })()
                      : `<button type="button" class="btn btn-outline btn-sm" data-triage-action="promote_one" data-item-id="${esc(item.id)}">仅转入看板</button>
                        <button type="button" class="btn btn-primary btn-sm" data-triage-action="promote_dispatch_one" data-item-id="${esc(item.id)}">转入看板并派发修复</button>`
                }
              </div>
            </div>
          </div>
        `;
      }

      function renderTriageView({ partial = false } = {}) {
        const root = document.getElementById('triageView');
        if (!root || state.view !== 'board' || state.layout !== 'triage') return;

        const conns = state.triage.connections || [];
        const plugins = state.triage.plugins || [];

        if (state.triage.loaded && conns.length === 0) {
          const primaryPlugin = plugins[0] || null;
          root.innerHTML = `
            <div class="triage-empty-pane">
              <div class="triage-onboard-card">
                <div>
                  <div style="font-size:17px;font-weight:660;color:var(--ag-text-primary);">接入外部工单收件箱</div>
                  <div style="font-size:13px;color:var(--ag-text-secondary);margin-top:5px;line-height:1.6;">
                    通过可插拔本地连接器，把外部缺陷/需求拉入独立收件箱做筛选、AI 根因分析与批量修复，人工验收后再安全回写远端。
                  </div>
                </div>
                <div class="triage-onboard-steps">
                  <div class="triage-onboard-step">
                    <strong>1. 安装连接器</strong>
                    <span>已扫描到 <b>${plugins.length}</b> 个本地连接器插件，支持任意平台扩展。</span>
                  </div>
                  <div class="triage-onboard-step">
                    <strong>2. 绑定项目</strong>
                    <span>将外部项目与本地仓库关联，凭据仅存本机私有库。</span>
                  </div>
                  <div class="triage-onboard-step">
                    <strong>3. 分析与回写</strong>
                    <span>复用 Antigravity 只读分析根因，人工确认后一键回写状态与评论。</span>
                  </div>
                </div>
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:2px;">
                  ${
                    primaryPlugin
                      ? `<button type="button" class="btn btn-primary btn-md" data-triage-action="quick_new_conn" data-plugin-id="${esc(primaryPlugin.id)}">+ 立即配置 ${esc(primaryPlugin.name)} 连接</button>`
                      : ''
                  }
                  <button type="button" class="btn btn-outline btn-md" data-triage-action="open_connectors_settings">管理外部连接器</button>
                  <button type="button" class="btn btn-ghost-link btn-md" data-triage-action="reload_inbox">重新扫描</button>
                </div>
              </div>
            </div>
          `;
          return;
        }

        if (!partial || !root.querySelector('#triageSplitShell')) {
          ensureTriageWorkbenchShell();
        }
        const splitEl = root.querySelector('#triageSplitShell');
        if (splitEl) {
          splitEl.classList.toggle(
            'is-narrow-detail',
            Boolean(state.triage.narrowDetailOpen && state.triage.selectedItemId)
          );
        }
        renderTriageTopBarControls();
        renderTriageStageBar();
        renderTriageQueueList();
        renderTriageDetailPane();
      }

      async function runTriageSync({ full = false } = {}) {
        if (state.triage.syncing) return;
        state.triage.syncMenuOpen = false;
        if (!state.triage.connectorsLoaded) {
          const ws = state.selectedProject && state.selectedProject !== '__ALL__' ? state.selectedProject : '';
          await loadConnectorsCatalog(ws);
        }
        const conns = (state.triage.connections || []).filter(
          (c) => c.enabled && (!state.triage.connectionFilter || c.id === state.triage.connectionFilter)
        );
        if (!conns.length) return showToast('没有可同步的已启用连接');
        state.triage.syncing = true;
        renderHeader();
        renderTriageTopBarControls();
        let totalFetched = 0;
        let failMsg = '';
        try {
          for (const c of conns) {
            try {
              const res = await callUiAction('connector_sync', {
                connectionId: c.id,
                full: Boolean(full),
              });
              totalFetched += Number(res.sync?.fetched || 0);
              if (res.triageSummary) state.triageSummary = res.triageSummary;
            } catch (err) {
              failMsg = err.message || '同步失败';
            }
          }
        } finally {
          state.triage.syncing = false;
          renderHeader();
        }
        await loadTriageInbox({ silent: false, keepSelection: true });
        showToast(failMsg ? `同步异常：${failMsg}` : `同步完成，拉取 ${totalFetched} 条更新`);
      }

      async function openTriageWritebackFromOverview(itemId) {
        if (!itemId) return;
        try {
          if (!state.triage.activeDetail || state.triage.activeDetail.item?.id !== itemId) {
            const det = await callUiAction('triage_detail', { itemId, hydrate: false, force: false });
            state.triage.activeDetail = det;
          }
        } catch {}
        openTriageWritebackModal([itemId]);
      }
      window.openTriageWritebackFromOverview = openTriageWritebackFromOverview;

      /* ---------------------------------------------------------------------
         Dedicated Human Writeback Gate Modal
         --------------------------------------------------------------------- */
      function openTriageWritebackModal(itemIds) {
        const ids = [...new Set((Array.isArray(itemIds) ? itemIds : [itemIds]).filter(Boolean))];
        if (!ids.length) return showToast('请先选择要回写的工单');
        const isBatch = ids.length > 1;
        const detail = !isBatch && state.triage.activeDetail?.item?.id === ids[0] ? state.triage.activeDetail : null;
        const singleItem = detail?.item || state.triage.items.find((i) => i.id === ids[0]) || null;
        const connMeta = detail?.connectionMeta || { defaultWritebackStatus: 'resolved', statusMap: {}, users: [] };
        const statusEntries = Object.entries(connMeta.statusMap || {});
        const defaultStatus = connMeta.defaultWritebackStatus || 'resolved';
        const defaultComment = !isBatch
          ? singleItem?.writebackNote ||
            (detail?.linkedReport?.summary
              ? `${detail.linkedReport.summary}${detail.linkedReport.verification ? `\n验证：${detail.linkedReport.verification}` : ''}`
              : '')
          : '';

        state.triage.writebackModalIds = ids;
        const modal = document.getElementById('triageWritebackModal');
        const backdrop = document.getElementById('triageWritebackBackdrop');
        if (!modal || !backdrop) return;

        modal.innerHTML = `
          <div class="composer-header">
            <div style="display:flex;align-items:center;gap:8px;">
              <span style="font-weight:650;font-size:15px;">${
                isBatch ? `批量人工确认并回写远端 (${ids.length} 条)` : `人工确认并回写远端 · #${esc(shortExternalKey(singleItem?.externalKey))}`
              }</span>
            </div>
            <button type="button" class="btn btn-icon" data-wb-close>✕</button>
          </div>
          <div class="composer-body" style="gap:14px;">
            <div style="padding:9px 11px;border-radius:8px;background:var(--ag-bg-secondary);border:1px solid var(--ag-border-secondary);font-size:12.5px;color:var(--ag-text-secondary);line-height:1.55;">
              ${
                isBatch
                  ? `将按每条工单对应连接器的默认回写状态逐条同步至远端平台，并附带下方评论。`
                  : `<strong style="color:var(--ag-text-primary);">${esc(singleItem?.title || '')}</strong><br/>Agent 无权修改外部平台；仅在您点击下方确认后，由本机连接器执行远端回写。`
              }
            </div>
            ${
              !isBatch
                ? `<div class="conn-form-grid">
                    <div class="conn-form-field">
                      <label for="wbStatusSelect">目标远端状态</label>
                      <select id="wbStatusSelect" class="ag-select" style="width:100%;height:34px;background-color:var(--tb-control-bg);">
                        ${
                          statusEntries.length > 0
                            ? statusEntries
                                .map(([k, lbl]) => `<option value="${esc(k)}" ${k === defaultStatus ? 'selected' : ''}>${esc(lbl)} (${esc(k)})</option>`)
                                .join('')
                            : `<option value="${esc(defaultStatus)}" selected>${esc(defaultStatus)}</option>`
                        }
                      </select>
                    </div>
                    <div class="conn-form-field">
                      <label for="wbAssigneeSelect">转交经办人（可选）</label>
                      <select id="wbAssigneeSelect" class="ag-select" style="width:100%;height:34px;background-color:var(--tb-control-bg);">
                        <option value="">保持当前经办人</option>
                        ${(connMeta.users || []).map((u) => `<option value="${esc(u.id)}">${esc(u.name || u.id)}</option>`).join('')}
                      </select>
                    </div>
                  </div>`
                : ''
            }
            <div class="conn-form-field">
              <label for="wbCommentInput">回写评论 / 验收说明（留空则不发评论）</label>
              <textarea id="wbCommentInput" class="ag-input ag-input-full" rows="5" style="min-height:110px;padding:9px 11px;font-family:inherit;font-size:13px;line-height:1.6;resize:vertical;" placeholder="例如：已修复根因并通过单元测试与本地验证…">${esc(defaultComment)}</textarea>
            </div>
          </div>
          <div class="modal-footer">
            <span style="font-size:11.5px;color:var(--ag-text-tertiary);">回写成功后本地自动归入「已完结」</span>
            <div style="display:flex;gap:8px;">
              <button type="button" class="btn btn-outline btn-md" data-wb-close>取消</button>
              <button type="button" class="btn btn-md btn-writeback-cta" id="btnConfirmTriageWriteback">确认回写远端</button>
            </div>
          </div>
        `;
        backdrop.classList.remove('hidden');
      }

      function closeTriageWritebackModal() {
        document.getElementById('triageWritebackBackdrop')?.classList.add('hidden');
        state.triage.writebackModalIds = [];
      }

      /* ---------------------------------------------------------------------
         Dedicated Connector Editor Modal (Cascading Dropdown UX)
         --------------------------------------------------------------------- */
      function getPluginInitialStatusMap(plugin, existingConn = null) {
        const base = {
          ...(plugin?.defaultStatusMap || {}),
          ...(existingConn?.statusMap || {}),
        };
        if (Object.keys(base).length === 0) {
          return {
            resolved: '已解决',
            verified: '已验证',
            closed: '已关闭',
            done: '已完成',
          };
        }
        return base;
      }

      function hasUsableConnectorCredentials(editing, plugin) {
        if (!editing || !plugin) return false;
        const schema = plugin.configSchema || [];
        const secretFields = schema.filter((f) => f.secret);
        if (secretFields.length === 0) return true;
        return secretFields.some((f) => {
          const val = String(editing.config?.[f.key] || '').trim();
          const st = editing.fieldStatus?.[f.key];
          return Boolean(val || st?.configured);
        });
      }

      async function fetchRemoteProjectsForEditor({ silent = false } = {}) {
        const editing = state.triage.editingConn;
        if (!editing) return;
        const plugin = (state.triage.plugins || []).find((p) => p.id === editing.pluginId);
        if (!plugin || !plugin.capabilities.includes('projects')) return;
        state.triage.remoteProjectsLoading = true;
        renderConnectorEditorModal();
        try {
          const res = await callUiAction('connector_remote_projects', {
            connectionId: editing.id || undefined,
            pluginId: editing.pluginId,
            config: editing.config,
          });
          if (state.triage.editingConn !== editing) return;
          state.triage.remoteProjectsCache = res.projects || [];
          if (state.triage.remoteProjectsCache.length > 0) {
            state.triage.manualRemoteProjectInput = false;
            if (!editing.remoteProjectId && state.triage.remoteProjectsCache.length === 1) {
              editing.remoteProjectId = state.triage.remoteProjectsCache[0].id;
              editing.remoteProjectName = state.triage.remoteProjectsCache[0].name;
            }
          }
          if (!silent) showToast(`已加载 ${state.triage.remoteProjectsCache.length} 个远端项目`);
        } catch (err) {
          if (state.triage.editingConn !== editing) return;
          if (!silent) {
            state.triage.connTestState = {
              kind: 'err',
              text: `拉取远端项目失败：${err.message || String(err)}`,
            };
          }
        } finally {
          if (state.triage.editingConn === editing) {
            state.triage.remoteProjectsLoading = false;
            renderConnectorEditorModal();
          }
        }
      }

      async function fetchStatusMapForEditor(remoteProjectId = '', { silent = true } = {}) {
        const editing = state.triage.editingConn;
        if (!editing) return;
        const plugin = (state.triage.plugins || []).find((p) => p.id === editing.pluginId);
        if (!plugin || !plugin.capabilities.includes('status_map')) return;
        state.triage.statusMapLoading = true;
        renderConnectorEditorModal();
        try {
          const res = await callUiAction('connector_status_map', {
            connectionId: editing.id || undefined,
            pluginId: editing.pluginId,
            config: editing.config,
            remoteProjectId: remoteProjectId || editing.remoteProjectId || '',
          });
          if (state.triage.editingConn !== editing) return;
          if (res?.statusMap && Object.keys(res.statusMap).length > 0) {
            state.triage.statusMapCache = res.statusMap;
          }
          if (!silent && res?.warning) showToast(res.warning);
        } catch {}
        finally {
          if (state.triage.editingConn === editing) {
            state.triage.statusMapLoading = false;
            renderConnectorEditorModal();
          }
        }
      }

      function openConnectorEditorModal(editingDraft) {
        const plugin = (state.triage.plugins || []).find((p) => p.id === editingDraft.pluginId);
        state.triage.editingConn = editingDraft;
        state.triage.remoteProjectsCache = [];
        state.triage.remoteProjectsLoading = false;
        state.triage.statusMapCache = getPluginInitialStatusMap(plugin, editingDraft);
        state.triage.statusMapLoading = false;
        state.triage.manualRemoteProjectInput = !plugin?.capabilities?.includes('projects');
        state.triage.manualWritebackStatusInput = false;
        state.triage.connTestState = null;
        renderConnectorEditorModal();
        document.getElementById('connEditorBackdrop')?.classList.remove('hidden');

        // Auto-load remote projects & workflow statuses when credentials are already available
        if (plugin && hasUsableConnectorCredentials(editingDraft, plugin)) {
          if (plugin.capabilities.includes('projects')) {
            fetchRemoteProjectsForEditor({ silent: true });
          }
          if (editingDraft.remoteProjectId && plugin.capabilities.includes('status_map')) {
            fetchStatusMapForEditor(editingDraft.remoteProjectId, { silent: true });
          }
        }
      }

      function closeConnectorEditorModal() {
        document.getElementById('connEditorBackdrop')?.classList.add('hidden');
        state.triage.editingConn = null;
        state.triage.remoteProjectsCache = [];
        state.triage.remoteProjectsLoading = false;
        state.triage.statusMapCache = {};
        state.triage.statusMapLoading = false;
        state.triage.manualRemoteProjectInput = false;
        state.triage.manualWritebackStatusInput = false;
        state.triage.connTestState = null;
      }

      function renderConnectorEditorModal() {
        const modal = document.getElementById('connEditorModal');
        const editing = state.triage.editingConn;
        if (!modal || !editing) return;
        const plugin = (state.triage.plugins || []).find((p) => p.id === editing.pluginId);
        if (!plugin) return;

        const schema = plugin.configSchema || [];
        const cfg = editing.config || {};
        const fieldStatus = editing.fieldStatus || {};
        const remoteProjs = state.triage.remoteProjectsCache || [];
        const statusMap = state.triage.statusMapCache || {};
        const statusEntries = Object.entries(statusMap);
        const curWbStatus = String(editing.defaultWritebackStatus || plugin.defaultWritebackStatus || 'resolved').trim();
        const hasCurWbInMap = statusEntries.some(([k]) => k === curWbStatus);
        const supportsProjects = plugin.capabilities.includes('projects');
        const useProjectSelect = supportsProjects && !state.triage.manualRemoteProjectInput;
        const hasCurProjInList = remoteProjs.some((rp) => rp.id === editing.remoteProjectId);
        const testSt = state.triage.connTestState;

        modal.innerHTML = `
          <div class="composer-header">
            <div style="display:flex;align-items:center;gap:9px;">
              <span class="conn-plugin-avatar" style="width:26px;height:26px;font-size:12px;">${esc((plugin.name || plugin.id).slice(0, 1).toUpperCase())}</span>
              <div style="font-weight:650;font-size:14.5px;">${editing.id ? '编辑外部连接' : '新建外部连接'} · ${esc(plugin.name)}</div>
            </div>
            <button type="button" class="btn btn-icon" data-conn-modal-close>✕</button>
          </div>
          <div class="conn-editor-body">
            ${
              schema.length > 0
                ? `<div class="conn-editor-section">
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                      <div class="conn-editor-section-title">1. 接口与凭据（仅存本机私有库）</div>
                      ${
                        supportsProjects
                          ? `<button type="button" class="btn btn-xs btn-outline" id="btnFetchRemoteProjects" ${state.triage.remoteProjectsLoading ? 'disabled' : ''}>
                              ${state.triage.remoteProjectsLoading ? '加载项目中…' : '验证并加载项目'}
                            </button>`
                          : ''
                      }
                    </div>
                    <div class="conn-form-grid">
                      ${schema
                        .map((f) => {
                          const st = fieldStatus[f.key] || {};
                          const val = cfg[f.key] !== undefined ? cfg[f.key] : f.default ?? '';
                          if (f.type === 'select') {
                            return `
                              <div class="conn-form-field">
                                <label>${esc(f.label)}${f.required ? ' *' : ''}</label>
                                <select class="ag-select" data-conn-cfg-key="${esc(f.key)}" style="width:100%;height:32px;background-color:var(--tb-control-bg);">
                                  ${(f.options || []).map((o) => `<option value="${esc(o.value)}" ${String(val) === String(o.value) ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}
                                </select>
                                ${f.help ? `<span class="conn-form-help">${esc(f.help)}</span>` : ''}
                              </div>
                            `;
                          }
                          if (f.type === 'boolean') {
                            return `
                              <div class="conn-form-field">
                                <label style="display:flex;align-items:center;gap:8px;margin-top:18px;">
                                  <input type="checkbox" data-conn-cfg-key="${esc(f.key)}" ${val === true || val === 'true' ? 'checked' : ''} />
                                  <span>${esc(f.label)}</span>
                                </label>
                                ${f.help ? `<span class="conn-form-help">${esc(f.help)}</span>` : ''}
                              </div>
                            `;
                          }
                          const ph =
                            f.secret && st.configured
                              ? `已配置 (${st.masked} · 来源 ${st.source})，留空保留原值`
                              : f.placeholder || (f.secret ? '输入密钥或 env:ENV_NAME' : '');
                          return `
                            <div class="conn-form-field span-2">
                              <label>${esc(f.label)}${f.required ? ' *' : ''}</label>
                              <input
                                type="${f.secret ? 'password' : f.type === 'number' ? 'number' : 'text'}"
                                class="ag-input"
                                data-conn-cfg-key="${esc(f.key)}"
                                value="${esc(val)}"
                                placeholder="${esc(ph)}"
                              />
                              ${f.help ? `<span class="conn-form-help">${esc(f.help)}</span>` : ''}
                            </div>
                          `;
                        })
                        .join('')}
                    </div>
                  </div>`
                : ''
            }

            <div class="conn-editor-section">
              <div class="conn-editor-section-title">${schema.length > 0 ? '2' : '1'}. 项目绑定与显示名称</div>
              <div class="conn-form-grid">
                <div class="conn-form-field">
                  <label for="connEditWorkspace">绑定本地仓库 *</label>
                  <select id="connEditWorkspace" class="ag-select" style="width:100%;height:32px;background-color:var(--tb-control-bg);">
                    ${state.projects
                      .map((p) => `<option value="${esc(p.path)}" ${p.path === editing.workspacePath ? 'selected' : ''}>${esc(p.name)}</option>`)
                      .join('')}
                  </select>
                </div>
                <div class="conn-form-field">
                  <label for="connEditName">连接显示名称</label>
                  <input type="text" class="ag-input" id="connEditName" value="${esc(editing.name || '')}" placeholder="留空自动使用远端项目名" />
                </div>
                <div class="conn-form-field span-2">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                    <label for="${useProjectSelect ? 'connEditRemoteProjectSelect' : 'connEditRemoteProjectId'}">${esc(plugin.remoteProjectLabel || '远端项目')}</label>
                    ${
                      supportsProjects
                        ? `<button type="button" class="btn btn-xs btn-ghost-link" id="btnToggleManualProject" style="padding:0 2px;font-size:11.5px;">
                            ${state.triage.manualRemoteProjectInput ? '切换为下拉选择' : '改用手动输入 ID'}
                          </button>`
                        : ''
                    }
                  </div>
                  ${
                    useProjectSelect
                      ? `<div style="display:flex;gap:8px;">
                          <select id="connEditRemoteProjectSelect" class="ag-select" style="flex:1;height:32px;background-color:var(--tb-control-bg);">
                            ${
                              state.triage.remoteProjectsLoading
                                ? `<option value="${esc(editing.remoteProjectId || '')}">正在加载远端项目列表…</option>`
                                : remoteProjs.length === 0
                                  ? `${
                                      editing.remoteProjectId
                                        ? `<option value="${esc(editing.remoteProjectId)}" selected>${esc(editing.remoteProjectName || editing.remoteProjectId)} (${esc(editing.remoteProjectId)})</option>`
                                        : `<option value="">请先填写上方凭据，再点击右侧「加载列表」</option>`
                                    }`
                                  : `<option value="">请选择远端项目（共 ${remoteProjs.length} 个）…</option>
                                    ${
                                      editing.remoteProjectId && !hasCurProjInList
                                        ? `<option value="${esc(editing.remoteProjectId)}" selected>${esc(editing.remoteProjectName || editing.remoteProjectId)} (${esc(editing.remoteProjectId)})</option>`
                                        : ''
                                    }
                                    ${remoteProjs
                                      .map(
                                        (rp) =>
                                          `<option value="${esc(rp.id)}" data-name="${esc(rp.name)}" ${rp.id === editing.remoteProjectId ? 'selected' : ''}>${esc(rp.name)} (${esc(rp.id)})</option>`
                                      )
                                      .join('')}`
                            }
                          </select>
                          <button type="button" class="btn btn-outline btn-sm" id="btnRefreshRemoteProjects" ${state.triage.remoteProjectsLoading ? 'disabled' : ''}>
                            ${state.triage.remoteProjectsLoading ? '加载中…' : '加载列表'}
                          </button>
                        </div>`
                      : `<input type="text" class="ag-input" id="connEditRemoteProjectId" value="${esc(editing.remoteProjectId || '')}" placeholder="${esc(plugin.remoteProjectPlaceholder || '输入远端项目 ID 或仓库标识')}" />`
                  }
                </div>
              </div>
            </div>

            <div class="conn-editor-section">
              <div class="conn-editor-section-title">${schema.length > 0 ? '3' : '2'}. 同步周期与回写策略</div>
              <div class="conn-form-grid">
                <div class="conn-form-field">
                  <label for="connEditAutoSync">后台自动增量同步</label>
                  <select id="connEditAutoSync" class="ag-select" style="width:100%;height:32px;background-color:var(--tb-control-bg);">
                    <option value="0" ${Number(editing.autoSyncMinutes || 0) === 0 ? 'selected' : ''}>仅手动同步</option>
                    <option value="5" ${Number(editing.autoSyncMinutes) === 5 ? 'selected' : ''}>每 5 分钟</option>
                    <option value="15" ${Number(editing.autoSyncMinutes) === 15 ? 'selected' : ''}>每 15 分钟</option>
                    <option value="30" ${Number(editing.autoSyncMinutes) === 30 ? 'selected' : ''}>每 30 分钟</option>
                    <option value="60" ${Number(editing.autoSyncMinutes) === 60 ? 'selected' : ''}>每 60 分钟</option>
                  </select>
                </div>
                <div class="conn-form-field">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                    <label for="${state.triage.manualWritebackStatusInput ? 'connEditWritebackStatus' : 'connEditWritebackStatusSelect'}">人工验收默认回写状态</label>
                    <button type="button" class="btn btn-xs btn-ghost-link" id="btnToggleManualWbStatus" style="padding:0 2px;font-size:11.5px;">
                      ${state.triage.manualWritebackStatusInput ? '下拉选择' : '自定义'}
                    </button>
                  </div>
                  ${
                    state.triage.manualWritebackStatusInput
                      ? `<input type="text" class="ag-input" id="connEditWritebackStatus" value="${esc(curWbStatus)}" placeholder="如 resolved / closed" />`
                      : `<select id="connEditWritebackStatusSelect" class="ag-select" style="width:100%;height:32px;background-color:var(--tb-control-bg);">
                          ${
                            state.triage.statusMapLoading
                              ? `<option value="${esc(curWbStatus)}">正在加载工作流状态…</option>`
                              : `${
                                  curWbStatus && !hasCurWbInMap
                                    ? `<option value="${esc(curWbStatus)}" selected>${esc(curWbStatus)}</option>`
                                    : ''
                                }
                                ${statusEntries
                                  .map(
                                    ([k, lbl]) =>
                                      `<option value="${esc(k)}" ${k === curWbStatus ? 'selected' : ''}>${esc(lbl)} (${esc(k)})</option>`
                                  )
                                  .join('')}`
                          }
                        </select>`
                  }
                </div>
                <div class="conn-form-field span-2">
                  <label style="display:flex;align-items:center;gap:8px;">
                    <input type="checkbox" id="connEditEnabled" ${editing.enabled !== false ? 'checked' : ''} />
                    <span>启用该连接实例</span>
                  </label>
                </div>
              </div>
            </div>

            ${
              testSt
                ? `<div class="conn-test-banner ${testSt.kind === 'ok' ? 'is-ok' : testSt.kind === 'err' ? 'is-err' : ''}">${esc(testSt.text)}</div>`
                : ''
            }
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-outline btn-md" id="btnTestConnEdit">测试连通性</button>
            <div style="display:flex;gap:8px;">
              <button type="button" class="btn btn-outline btn-md" data-conn-modal-close>取消</button>
              <button type="button" class="btn btn-primary btn-md" id="btnSaveConnEdit">保存连接</button>
            </div>
          </div>
        `;
      }

      /* ---------------------------------------------------------------------
         Settings -> External Connectors Tab (Clean Flat Group Layout)
         --------------------------------------------------------------------- */
      function renderConnectorsSettingsPane(box) {
        const plugins = state.triage.plugins || [];
        const pluginErrors = state.triage.pluginErrors || [];
        const connections = state.triage.connections || [];
        const dirText = state.triage.connectorsDir || '';

        box.innerHTML = `
          <div class="conn-page">
            <div class="section-header" style="margin-bottom:0;">
              <div>
                <h2>外部连接器</h2>
                <p>通过本地可插拔连接器接入外部工单源；凭据仅存本机私有库，所有远端回写均经人工确认。</p>
              </div>
              <button type="button" class="btn btn-outline btn-sm" id="btnReloadConnectorsCatalog">↻ 重新扫描</button>
            </div>

            <div class="setting-group">
              <div class="conn-group-head">
                <div class="conn-group-title">
                  <span>已配置连接</span>
                  <span class="conn-group-count">${connections.length}</span>
                </div>
                <span style="font-size:12px;color:var(--ag-text-tertiary);">每个本地项目可绑定多个外部源，定时同步由后台 sidecar 独立执行</span>
              </div>
              ${
                connections.length === 0
                  ? `<div class="conn-empty-row">
                      暂无已配置连接实例。${plugins.length > 0 ? '在下方已安装插件中点击「+ 添加连接」即可绑定项目。' : '将连接器插件放入本地插件目录并点击「重新扫描」。'}
                    </div>`
                  : connections
                      .map((c) => {
                        const healthClass = !c.enabled || !c.pluginInstalled ? 'is-disabled' : c.lastSyncError ? 'is-error' : '';
                        const projName = state.projects.find((p) => p.path === c.workspacePath)?.name || c.workspacePath;
                        const wbCount = Number(c.counts?.readyWriteback || 0);
                        return `
                          <div class="conn-instance-row">
                            <div class="conn-instance-main">
                              <span class="conn-health-dot ${healthClass}" title="${!c.enabled ? '已停用' : c.lastSyncError ? '上次同步异常' : '运行正常'}"></span>
                              <div style="min-width:0;flex:1;">
                                <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">
                                  <strong style="font-size:14px;font-weight:620;color:var(--ag-text-primary);">${esc(c.name)}</strong>
                                  <span class="triage-row-tag">${esc(c.pluginName)}</span>
                                  ${!c.enabled ? `<span class="triage-row-tag">已停用</span>` : ''}
                                  ${!c.pluginInstalled ? `<span class="triage-row-tag is-warn">插件缺失</span>` : ''}
                                </div>
                                <div class="conn-mapping-line">
                                  <span class="conn-mapping-chip">${esc(projName)}</span>
                                  <span style="color:var(--ag-text-tertiary);">→</span>
                                  <span class="conn-mapping-chip">${esc(c.remoteProjectName || c.remoteProjectId || '未指定远端项目')}</span>
                                </div>
                                <div class="conn-stats-line">
                                  <span>总工单 <strong>${c.counts.total}</strong></span>
                                  <span>待处理 <strong>${c.counts.inbox}</strong></span>
                                  <span class="${wbCount > 0 ? 'is-wb' : ''}">待回写 <strong>${wbCount}</strong></span>
                                  <span>·</span>
                                  <span>${c.autoSyncMinutes > 0 ? `每 ${c.autoSyncMinutes} 分钟自动同步` : '手动同步'}</span>
                                  <span>·</span>
                                  <span>上次同步 ${formatShortTime(c.lastSyncAt)}</span>
                                  ${c.lastSyncError ? `<span style="color:var(--ag-danger-fg);">· 异常：${esc(c.lastSyncError)}</span>` : ''}
                                </div>
                              </div>
                            </div>
                            <div class="conn-row-actions">
                              <button type="button" class="btn btn-xs btn-outline" data-conn-open-inbox="${esc(c.id)}" data-conn-ws="${esc(c.workspacePath)}" title="跳转到该连接的工单视图">查看工单</button>
                              <button type="button" class="btn btn-xs btn-outline" data-conn-sync="${esc(c.id)}">同步</button>
                              <button type="button" class="btn btn-xs btn-outline" data-conn-edit="${esc(c.id)}">配置</button>
                              <button type="button" class="tag-mgr-del-btn" data-conn-delete="${esc(c.id)}" title="删除连接">✕</button>
                            </div>
                          </div>
                        `;
                      })
                      .join('')
              }
            </div>

            <div class="setting-group">
              <div class="conn-group-head">
                <div class="conn-group-title">
                  <span>已安装插件</span>
                  <span class="conn-group-count">${plugins.length}</span>
                </div>
                ${
                  dirText
                    ? `<button type="button" class="conn-dir-chip" id="btnCopyConnectorsDir" title="点击复制本地插件目录：${esc(dirText)}">
                        <span class="conn-dir-chip-path">${esc(dirText)}</span>
                        <span style="font-family:var(--ag-font-sans);color:var(--ag-accent);flex-shrink:0;">复制</span>
                      </button>`
                    : ''
                }
              </div>
              ${
                pluginErrors.length > 0
                  ? `<div style="padding:10px 18px;border-bottom:1px solid var(--ag-border-secondary);">
                      <div class="conn-test-banner is-err">${pluginErrors.map((e) => `目录 ${esc(e.dir)} 加载失败：${esc(e.error)}`).join('<br/>')}</div>
                    </div>`
                  : ''
              }
              ${
                plugins.length === 0
                  ? `<div class="conn-empty-row">
                      暂未检测到连接器插件。支持 ESM（热重载）与 CLI 子进程两种格式，将插件目录放入上方本地路径并点击「重新扫描」即可识别（协议见 <code>docs/connectors.md</code>）。
                    </div>`
                  : plugins
                      .map(
                        (pl) => `
                          <div class="conn-plugin-row">
                            <div class="conn-plugin-main">
                              <span class="conn-plugin-avatar">${esc((pl.name || pl.id).slice(0, 1).toUpperCase())}</span>
                              <div style="min-width:0;flex:1;">
                                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                                  <strong style="font-size:14px;font-weight:620;color:var(--ag-text-primary);">${esc(pl.name)}</strong>
                                  <span class="triage-row-tag">${esc(pl.type.toUpperCase())} · v${esc(pl.version)}</span>
                                  <span class="mono-id" style="font-size:11.5px;color:var(--ag-text-tertiary);">${esc(pl.id)}</span>
                                </div>
                                <div style="font-size:12.5px;color:var(--ag-text-secondary);line-height:1.5;margin-top:4px;">${esc(pl.description || '外部工单连接器')}</div>
                                <div class="conn-cap-list">
                                  ${pl.capabilities.map((c) => `<span class="conn-cap-chip">${esc(CAPABILITY_LABELS[c] || c)}</span>`).join('')}
                                </div>
                              </div>
                            </div>
                            <div class="conn-row-actions">
                              <button type="button" class="btn btn-primary btn-sm" data-conn-new-plugin="${esc(pl.id)}">+ 添加连接</button>
                            </div>
                          </div>
                        `
                      )
                      .join('')
              }
            </div>
          </div>
        `;
      }

      function collectConnFormConfig() {
        const cfg = {};
        document.querySelectorAll('#connEditorModal [data-conn-cfg-key]').forEach((el) => {
          const k = el.dataset.connCfgKey;
          if (!k) return;
          if (el.type === 'checkbox') cfg[k] = el.checked;
          else cfg[k] = el.value;
        });
        return cfg;
      }

      function snapshotConnEditorFormIntoDraft() {
        const editing = state.triage.editingConn;
        if (!editing) return;
        editing.config = { ...(editing.config || {}), ...collectConnFormConfig() };
        const nameEl = document.getElementById('connEditName');
        const wsEl = document.getElementById('connEditWorkspace');
        const rpSel = document.getElementById('connEditRemoteProjectSelect');
        const rpEl = document.getElementById('connEditRemoteProjectId');
        const syncEl = document.getElementById('connEditAutoSync');
        const wbSel = document.getElementById('connEditWritebackStatusSelect');
        const wbEl = document.getElementById('connEditWritebackStatus');
        const enEl = document.getElementById('connEditEnabled');
        if (nameEl) editing.name = nameEl.value;
        if (wsEl) editing.workspacePath = wsEl.value;
        if (rpSel) {
          editing.remoteProjectId = rpSel.value;
          const opt = rpSel.selectedOptions?.[0];
          if (opt?.dataset?.name) editing.remoteProjectName = opt.dataset.name;
        } else if (rpEl) {
          editing.remoteProjectId = rpEl.value;
        }
        if (syncEl) editing.autoSyncMinutes = Number(syncEl.value || 0);
        if (wbSel) editing.defaultWritebackStatus = wbSel.value;
        else if (wbEl) editing.defaultWritebackStatus = wbEl.value;
        if (enEl) editing.enabled = enEl.checked;
      }

      async function flushTriageNoteSave(itemId, text) {
        if (!itemId) return;
        state.triage.noteSaveState = 'saving';
        const lbl = document.getElementById('triageNoteStateLabel');
        if (lbl) lbl.textContent = '保存中…';
        try {
          const detail = await callUiAction('triage_update_item', { itemId, repairNote: text });
          if (state.triage.selectedItemId === itemId) {
            state.triage.activeDetail = detail;
            state.triage.noteSaveState = 'saved';
            const lbl2 = document.getElementById('triageNoteStateLabel');
            if (lbl2) lbl2.textContent = '已自动保存';
          }
          const idx = state.triage.items.findIndex((i) => i.id === itemId);
          if (idx >= 0 && detail.item) state.triage.items[idx] = { ...state.triage.items[idx], ...detail.item };
        } catch {
          state.triage.noteSaveState = 'dirty';
          const lbl2 = document.getElementById('triageNoteStateLabel');
          if (lbl2) lbl2.textContent = '保存失败';
        }
      }

      async function openExternalUrl(url) {
        const clean = String(url || '').trim();
        if (!/^https?:\/\//i.test(clean)) return showToast('无效的外部链接');
        try {
          const res = await sendRpc('ui/open-link', { url: clean }, 5000);
          if (!res?.isError) return;
        } catch {}
        try {
          const win = window.open(clean, '_blank', 'noopener,noreferrer');
          if (win) return;
        } catch {}
        if (typeof copyText === 'function') {
          await copyText(clean);
          showToast('当前环境拦截弹窗，已复制原单链接到剪贴板');
        }
      }

      async function dispatchStandalonePromptWithRouting({ workspacePath, prompt, title = '' }) {
        const plan = typeof resolveDispatchPlan === 'function' ? resolveDispatchPlan(workspacePath, '') : { kind: 'project_new' };
        const proj = typeof getProjectMetaByWorkspace === 'function' ? getProjectMetaByWorkspace(workspacePath) : null;
        const projTitle = proj?.name || (workspacePath ? workspacePath.split('/').pop() : '目标项目');
        const sessions = proj?.recentSessions || [];

        if (plan.kind === 'project_session' && plan.conversationId) {
          await callUiAction('triage_dispatch_prompt', {
            workspacePath,
            targetConversationId: plan.conversationId,
            prompt,
            title,
          });
          const sessTitle = sessions.find((s) => s.id === plan.conversationId)?.title;
          return {
            launched: true,
            toast: sessTitle ? `已投递至项目「${projTitle}」会话「${sessTitle}」` : `已投递至项目「${projTitle}」指定会话`,
          };
        }

        if (plan.kind === 'dispatcher') {
          await callUiAction('triage_dispatch_prompt', { workspacePath, prompt, title });
          return { launched: true, toast: `已在后台空间启动执行` };
        }

        const effPrefs = typeof getEffectiveProjectPrefs === 'function' ? getEffectiveProjectPrefs(workspacePath) : (state.preferences || {});
        const strategy = effPrefs.projectSessionStrategy || 'new';
        if (strategy === 'ask' && typeof chooseProjectSessionDialog === 'function') {
          const choice = await chooseProjectSessionDialog({ workspacePath });
          if (choice.kind === 'cancel') return { launched: false, canceled: true, toast: '' };
          if (choice.kind === 'dispatcher') {
            await callUiAction('triage_dispatch_prompt', { workspacePath, prompt, title });
            return { launched: true, toast: '已在后台空间新开会话执行' };
          }
          if (choice.kind === 'project_session' && choice.conversationId) {
            const chosenTitle = sessions.find((s) => s.id === choice.conversationId)?.title || choice.conversationId.slice(0, 8);
            await callUiAction('triage_dispatch_prompt', {
              workspacePath,
              targetConversationId: choice.conversationId,
              prompt,
              title,
            });
            return { launched: true, toast: `已投递至项目「${projTitle}」会话「${chosenTitle}」` };
          }
        } else if (strategy === 'reuse_recent' && sessions.length > 0) {
          await callUiAction('triage_dispatch_prompt', {
            workspacePath,
            targetConversationId: sessions[0].id,
            prompt,
            title,
          });
          return { launched: true, toast: `已投递至项目「${projTitle}」会话「${sessions[0].title}」` };
        }

        if (typeof canCreateProjectConversationViaApi === 'function' && canCreateProjectConversationViaApi(workspacePath)) {
          try {
            await callUiAction('triage_dispatch_prompt', {
              workspacePath,
              targetConversationId: DISPATCH_TARGET_PROJECT_NEW,
              prompt,
              title,
            });
            return { launched: true, toast: `已在项目「${projTitle}」中新开会话执行` };
          } catch {}
        }

        if (typeof canHostCreateProjectConversation === 'function' && canHostCreateProjectConversation(workspacePath)) {
          const ok = await launchBackgroundConversation(prompt);
          if (ok) {
            return { launched: true, toast: `已在项目「${projTitle}」中新开会话执行` };
          }
        }

        const fallback = effPrefs.projectGlobalFallback || 'ask';
        if (fallback === 'reuse_recent' && sessions.length > 0) {
          await callUiAction('triage_dispatch_prompt', {
            workspacePath,
            targetConversationId: sessions[0].id,
            prompt,
            title,
          });
          return { launched: true, toast: `已投递至项目「${projTitle}」会话「${sessions[0].title}」` };
        }

        const canApiNew =
          typeof canCreateProjectConversationViaApi === 'function' && canCreateProjectConversationViaApi(workspacePath);
        if (fallback === 'ask' && (sessions.length > 0 || canApiNew)) {
          const selectOptions = [
            ...(canApiNew ? [{ value: DISPATCH_TARGET_PROJECT_NEW, label: `在项目「${projTitle}」中新开会话（推荐）` }] : []),
            ...sessions.map((s) => ({ value: s.id, label: s.title })),
          ];
          const dlg = await openAppDialog({
            mode: 'confirm',
            title: `选择项目会话执行 · ${projTitle}`,
            message: canApiNew
              ? `可直接在项目「${projTitle}」中新开会话、投递到已有会话，或改用后台新开会话：`
              : '当前面板处于全局或跨项目视图，宿主暂不支持直接在该项目窗口中新建空白会话。可投递到该项目已有会话中执行，或改用后台新开会话：',
            select: {
              label: `项目「${projTitle}」执行会话`,
              value: selectOptions[0].value,
              options: selectOptions,
            },
            confirmText: '开始执行',
            altText: '后台新开会话',
            cancelText: '取消',
          });
          if (dlg.action === 'confirm') {
            const chosenId = dlg.selectValue || selectOptions[0].value;
            if (chosenId === DISPATCH_TARGET_PROJECT_NEW) {
              await callUiAction('triage_dispatch_prompt', {
                workspacePath,
                targetConversationId: DISPATCH_TARGET_PROJECT_NEW,
                prompt,
                title,
              });
              return { launched: true, toast: `已在项目「${projTitle}」中新开会话执行` };
            }
            const chosenTitle = sessions.find((s) => s.id === chosenId)?.title || chosenId.slice(0, 8);
            await callUiAction('triage_dispatch_prompt', {
              workspacePath,
              targetConversationId: chosenId,
              prompt,
              title,
            });
            return { launched: true, toast: `已投递至项目「${projTitle}」会话「${chosenTitle}」` };
          }
          if (dlg.action === 'alt') {
            await callUiAction('triage_dispatch_prompt', { workspacePath, prompt, title });
            return { launched: true, toast: `已在后台空间新开会话执行` };
          }
          return { launched: false, canceled: true, toast: '' };
        }

        try {
          await callUiAction('triage_dispatch_prompt', { workspacePath, prompt, title });
          return {
            launched: true,
            toast:
              sessions.length === 0
                ? `项目「${projTitle}」尚无历史会话，已在后台空间新开会话执行`
                : `已在后台空间新开会话执行`,
          };
        } catch (err) {
          if (typeof copyText === 'function') {
            await copyText(prompt);
            return { launched: false, toast: `${err.message || '后台派发不可用'}；已复制指令到剪贴板` };
          }
          throw err;
        }
      }

      /* ---------------------------------------------------------------------
         Delegated Events: Triage Workbench, Resizer, Modals, Settings
         --------------------------------------------------------------------- */
      function initTriageAndConnectorEvents() {
        const triageEl = document.getElementById('triageView');

        // Close triage popovers on outside click / Escape
        document.addEventListener('mousedown', (e) => {
          if (state.layout !== 'triage' || state.view !== 'board') return;
          let changed = false;
          if (state.triage.filterPopOpen && !e.target.closest('#triageFilterPopWrap')) {
            state.triage.filterPopOpen = false;
            changed = true;
          }
          if (state.triage.syncMenuOpen && !e.target.closest('#triageBarRight .triage-pop-wrap')) {
            state.triage.syncMenuOpen = false;
            changed = true;
          }
          if (state.triage.moreStageOpen && !e.target.closest('#triageStageBar .triage-pop-wrap')) {
            state.triage.moreStageOpen = false;
            changed = true;
          }
          if (state.triage.detailMoreOpen && !e.target.closest('#triageDetailPane .triage-pop-wrap')) {
            state.triage.detailMoreOpen = false;
            changed = true;
          }
          if (changed) {
            renderTriageTopBarControls();
            renderTriageStageBar();
            renderTriageDetailPane();
          }
        });

        // Keyboard navigation in triage queue (ArrowUp / ArrowDown / Escape)
        document.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') {
            if (!document.getElementById('triageWritebackBackdrop')?.classList.contains('hidden')) {
              closeTriageWritebackModal();
              return;
            }
            if (!document.getElementById('connEditorBackdrop')?.classList.contains('hidden')) {
              closeConnectorEditorModal();
              return;
            }
            if (state.triage.filterPopOpen || state.triage.syncMenuOpen || state.triage.moreStageOpen || state.triage.detailMoreOpen) {
              state.triage.filterPopOpen = false;
              state.triage.syncMenuOpen = false;
              state.triage.moreStageOpen = false;
              state.triage.detailMoreOpen = false;
              renderTriageView({ partial: true });
            }
            return;
          }
          if (state.view !== 'board' || state.layout !== 'triage') return;
          if (isEditingFormControl() || document.activeElement?.id === 'triageSearchInput') return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            const items = state.triage.items || [];
            if (!items.length) return;
            const idx = items.findIndex((i) => i.id === state.triage.selectedItemId);
            const nextIdx =
              e.key === 'ArrowDown'
                ? Math.min(items.length - 1, idx < 0 ? 0 : idx + 1)
                : Math.max(0, idx <= 0 ? 0 : idx - 1);
            const nextItem = items[nextIdx];
            if (nextItem && nextItem.id !== state.triage.selectedItemId) {
              e.preventDefault();
              state.triage.selectedItemId = nextItem.id;
              state.triage.activeDetail = null;
              state.triage.noteDrawerOpen = false;
              renderTriageQueueList();
              renderTriageDetailPane();
              loadTriageItemDetail(nextItem.id, { hydrate: true, force: false, silent: false });
              document.querySelector(`[data-triage-select-id="${CSS.escape(nextItem.id)}"]`)?.scrollIntoView({ block: 'nearest' });
            }
          }
        });

        // Draggable Resizer
        triageEl?.addEventListener('mousedown', (e) => {
          const resizer = e.target.closest('#triageResizer');
          if (!resizer) return;
          e.preventDefault();
          const queuePane = document.getElementById('triageQueuePane');
          if (!queuePane) return;
          const startX = e.clientX;
          const startW = queuePane.getBoundingClientRect().width;
          resizer.classList.add('dragging');
          document.body.style.cursor = 'col-resize';
          const onMove = (ev) => {
            const nextW = Math.max(280, Math.min(540, startW + (ev.clientX - startX)));
            queuePane.style.setProperty('--triage-queue-w', `${nextW}px`);
          };
          const onUp = () => {
            resizer.classList.remove('dragging');
            document.body.style.cursor = '';
            saveTriageQueueWidth(queuePane.getBoundingClientRect().width);
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
          };
          document.addEventListener('mousemove', onMove);
          document.addEventListener('mouseup', onUp);
        });

        // Input events (debounced search + debounced repair note autosave)
        triageEl?.addEventListener('input', (e) => {
          if (e.target?.id === 'triageSearchInput') {
            state.triage.search = e.target.value;
            document.getElementById('triageSearchClearBtn')?.classList.toggle('hidden', !state.triage.search);
            clearTimeout(triageSearchTimer);
            triageSearchTimer = setTimeout(() => loadTriageInbox({ silent: true, keepSelection: true }), 180);
            return;
          }
          if (e.target?.id === 'triageRepairNoteInput') {
            const itemId = e.target.dataset.itemId || state.triage.selectedItemId;
            const val = e.target.value;
            state.triage.noteDraftItemId = itemId;
            state.triage.noteDraftText = val;
            state.triage.noteSaveState = 'dirty';
            const lbl = document.getElementById('triageNoteStateLabel');
            if (lbl) lbl.textContent = '待保存…';
            clearTimeout(triageNoteSaveTimer);
            triageNoteSaveTimer = setTimeout(() => flushTriageNoteSave(itemId, val), 1400);
          }
        });

        triageEl?.addEventListener('change', (e) => {
          const target = e.target;
          if (!target) return;
          if (target.matches('[data-triage-check-id]')) {
            const id = target.dataset.triageCheckId;
            if (target.checked) state.triage.selectedIds.add(id);
            else state.triage.selectedIds.delete(id);
            renderTriageQueueList();
            return;
          }
          if (target.id === 'triageConnSelect') {
            state.triage.connectionFilter = target.value;
            loadTriageInbox({ silent: false, keepSelection: false });
          } else if (target.id === 'triageSeverityFilter') {
            state.triage.severityFilter = target.value;
            loadTriageInbox({ silent: true, keepSelection: true });
          } else if (target.id === 'triageRemoteStatusFilter') {
            state.triage.remoteStatusFilter = target.value;
            loadTriageInbox({ silent: true, keepSelection: true });
          } else if (target.id === 'triageAssigneeFilter') {
            state.triage.assigneeFilter = target.value;
            loadTriageInbox({ silent: true, keepSelection: true });
          } else if (target.id === 'triageSortSelect') {
            state.triage.sort = target.value;
            loadTriageInbox({ silent: true, keepSelection: true });
          }
        });

        triageEl?.addEventListener('click', async (e) => {
          if (e.target.closest('#triageSearchClearBtn')) {
            state.triage.search = '';
            const inp = document.getElementById('triageSearchInput');
            if (inp) {
              inp.value = '';
              inp.focus();
            }
            loadTriageInbox({ silent: true, keepSelection: true });
            return;
          }
          if (e.target.closest('#triageFilterTrigger')) {
            state.triage.filterPopOpen = !state.triage.filterPopOpen;
            renderTriageTopBarControls();
            return;
          }

          const openTaskEl = e.target.closest('[data-triage-open-task]');
          if (openTaskEl) {
            e.stopPropagation();
            const taskId = openTaskEl.dataset.triageOpenTask;
            if (taskId && typeof openTaskModal === 'function') openTaskModal(taskId, 'overview');
            return;
          }

          const previewEl = e.target.closest('[data-triage-preview-att]');
          if (previewEl) {
            e.stopPropagation();
            openTriageAttachmentLightbox(previewEl.dataset.triagePreviewAtt);
            return;
          }

          const copyPathEl = e.target.closest('[data-triage-copy-path]');
          if (copyPathEl) {
            e.stopPropagation();
            if (typeof copyText === 'function') {
              await copyText(copyPathEl.dataset.triageCopyPath);
              showToast(`已复制路径：${copyPathEl.dataset.triageCopyPath}`);
            }
            return;
          }

          const stageBtn = e.target.closest('[data-triage-stage]');
          if (stageBtn) {
            state.triage.stage = stageBtn.dataset.triageStage;
            state.triage.moreStageOpen = false;
            loadTriageInbox({ silent: false, keepSelection: false });
            return;
          }

          const actionBtn = e.target.closest('[data-triage-action]');
          if (actionBtn) {
            e.stopPropagation();
            const action = actionBtn.dataset.triageAction;
            const itemId = actionBtn.dataset.itemId || state.triage.selectedItemId;

            if (action === 'open_external_url') {
              await openExternalUrl(actionBtn.dataset.url || '');
              return;
            }
            if (action === 'copy_ext_key') {
              const key = actionBtn.dataset.extKey || '';
              if (key && typeof copyText === 'function') {
                await copyText(key);
                showToast(`已复制完整单号：#${key}`);
              }
              return;
            }
            if (action === 'toggle_sync_menu') {
              state.triage.syncMenuOpen = !state.triage.syncMenuOpen;
              renderTriageTopBarControls();
              return;
            }
            if (action === 'toggle_more_stage') {
              state.triage.moreStageOpen = !state.triage.moreStageOpen;
              renderTriageStageBar();
              return;
            }
            if (action === 'toggle_detail_more') {
              state.triage.detailMoreOpen = !state.triage.detailMoreOpen;
              renderTriageDetailPane();
              return;
            }
            if (action === 'toggle_note_drawer') {
              state.triage.noteDrawerOpen = !state.triage.noteDrawerOpen;
              renderTriageDetailPane();
              if (state.triage.noteDrawerOpen) {
                setTimeout(() => document.getElementById('triageRepairNoteInput')?.focus(), 0);
              }
              return;
            }
            if (action === 'append_suspected_files') {
              const files = state.triage.activeDetail?.item?.diagnosis?.suspectedFiles || [];
              if (!files.length) return;
              const snippet = `重点排查文件：${files.join('、')}`;
              const cur =
                state.triage.noteDraftItemId === itemId && state.triage.noteDraftText !== undefined
                  ? state.triage.noteDraftText
                  : state.triage.activeDetail?.item?.repairNote || '';
              const next = cur.includes(snippet) ? cur : cur.trim() ? `${cur.trim()}\n${snippet}` : snippet;
              state.triage.noteDraftItemId = itemId;
              state.triage.noteDraftText = next;
              state.triage.noteDrawerOpen = true;
              renderTriageDetailPane();
              await flushTriageNoteSave(itemId, next);
              return;
            }
            if (action === 'reset_filters') {
              state.triage.search = '';
              state.triage.severityFilter = '';
              state.triage.remoteStatusFilter = '';
              state.triage.assigneeFilter = '';
              state.triage.filterPopOpen = false;
              loadTriageInbox({ silent: false, keepSelection: true });
              return;
            }
            if (action === 'quick_new_conn') {
              const pluginId = actionBtn.dataset.pluginId;
              const plugin = state.triage.plugins.find((p) => p.id === pluginId);
              if (!plugin) return;
              const defaultWs =
                (state.selectedProject && state.selectedProject !== '__ALL__'
                  ? state.selectedProject
                  : state.projects[0]?.path) || '';
              openConnectorEditorModal({
                id: '',
                pluginId,
                name: '',
                workspacePath: defaultWs,
                remoteProjectId: '',
                remoteProjectName: '',
                autoSyncMinutes: 15,
                defaultWritebackStatus: plugin.defaultWritebackStatus || 'resolved',
                enabled: true,
                config: {},
                fieldStatus: {},
              });
              return;
            }
            if (action === 'open_connectors_settings') {
              state.view = 'settings';
              state.settingsTab = 'connectors';
              renderBoardOrSettings(false);
              await loadConnectorsCatalog('');
              if (state.view === 'settings' && state.settingsTab === 'connectors') renderSettingsPane();
              return;
            }
            if (action === 'reload_inbox') {
              await loadTriageInbox({ silent: false, keepSelection: true });
              return;
            }
            if (action === 'toggle_batch') {
              state.triage.batchMode = !state.triage.batchMode;
              if (!state.triage.batchMode) state.triage.selectedIds.clear();
              renderTriageQueueList();
              return;
            }
            if (action === 'toggle_select_all') {
              const allIds = (state.triage.items || []).map((i) => i.id);
              if (state.triage.selectedIds.size === allIds.length && allIds.length > 0) state.triage.selectedIds.clear();
              else state.triage.selectedIds = new Set(allIds);
              renderTriageQueueList();
              return;
            }
            if (action === 'sync_now' || action === 'sync_full') {
              await runTriageSync({ full: action === 'sync_full' });
              return;
            }
            if (action === 'hydrate_force' && itemId) {
              await loadTriageItemDetail(itemId, { hydrate: true, force: true, silent: false });
              showToast('已刷新完整描述与截图缓存');
              return;
            }
            if ((action === 'ignore_local' || action === 'reopen_local' || action === 'mark_ready_writeback') && itemId) {
              state.triage.detailMoreOpen = false;
              const nextState =
                action === 'ignore_local' ? 'ignored' : action === 'mark_ready_writeback' ? 'ready_writeback' : 'inbox';
              try {
                const detail = await callUiAction('triage_update_item', { itemId, triageState: nextState });
                state.triage.activeDetail = detail;
                showToast(
                  nextState === 'ignored' ? '已移入本地忽略' : nextState === 'ready_writeback' ? '已标记为待回写' : '已移回待处理'
                );
                await loadTriageInbox({ silent: false, keepSelection: true });
              } catch (err) {
                showToast(err.message || '状态更新失败');
              }
              return;
            }
            if (action === 'back_to_list') {
              state.triage.narrowDetailOpen = false;
              document.getElementById('triageSplitShell')?.classList.remove('is-narrow-detail');
              return;
            }
            if (action === 'step_item') {
              const delta = Number(actionBtn.dataset.step || 0);
              const items = state.triage.items || [];
              const curIdx = items.findIndex((i) => i.id === state.triage.selectedItemId);
              const nextItem = items[curIdx + delta];
              if (nextItem) {
                state.triage.selectedItemId = nextItem.id;
                state.triage.activeDetail = null;
                state.triage.noteDrawerOpen = false;
                state.triage.detailMoreOpen = false;
                state.triage.narrowDetailOpen = true;
                renderTriageQueueList();
                renderTriageDetailPane();
                loadTriageItemDetail(nextItem.id, { hydrate: true, force: false, silent: false });
              }
              return;
            }
            if (action === 'cancel_diagnose') {
              if (!itemId) return;
              const targetItem =
                (state.triage.activeDetail?.item?.id === itemId && state.triage.activeDetail.item) ||
                state.triage.items.find((x) => x.id === itemId);
              const fallbackState = targetItem?.diagnosis ? 'triaged' : 'inbox';
              try {
                const res = await callUiAction('triage_update_item', {
                  itemId,
                  triageState: fallbackState,
                });
                if (res.triageSummary) state.triageSummary = res.triageSummary;
                if (state.triage.activeDetail?.item?.id === itemId && res.item) {
                  state.triage.activeDetail.item = res.item;
                }
                showToast('已重置分析中状态，可随时重新发起分析');
                await loadTriageInbox({ silent: true, keepSelection: true });
              } catch (err) {
                showToast(err.message || '取消分析状态失败');
              }
              return;
            }
            if (action === 'diagnose_one' || action === 'batch_diagnose') {
              const targetIds = action === 'batch_diagnose' ? [...state.triage.selectedIds] : [itemId].filter(Boolean);
              if (!targetIds.length) return showToast('请先选择工单');
              const prevStates = new Map(
                targetIds.map((id) => [
                  id,
                  state.triage.items.find((x) => x.id === id)?.diagnosis ? 'triaged' : 'inbox',
                ])
              );
              try {
                const res = await callUiAction('triage_diagnose', { itemIds: targetIds });
                if (res.triageSummary) state.triageSummary = res.triageSummary;
                await loadTriageInbox({ silent: true, keepSelection: true });
                const firstItem = state.triage.items.find((x) => x.id === targetIds[0]);
                const title =
                  targetIds.length === 1 && firstItem
                    ? `[AI分析] #${shortExternalKey(firstItem.externalKey)} ${firstItem.title}`
                    : `[AI分析] ${targetIds.length} 条外部工单`;
                const out = await dispatchStandalonePromptWithRouting({
                  workspacePath: res.workspacePath,
                  prompt: res.prompt,
                  title,
                });
                if (out?.canceled) {
                  for (const id of targetIds) {
                    const prev = prevStates.get(id) || 'inbox';
                    await callUiAction('triage_update_item', { itemId: id, triageState: prev }).catch(() => {});
                  }
                } else if (out?.toast) {
                  showToast(out.toast);
                }
                await loadTriageInbox({ silent: true, keepSelection: true });
              } catch (err) {
                for (const id of targetIds) {
                  const prev = prevStates.get(id) || 'inbox';
                  await callUiAction('triage_update_item', { itemId: id, triageState: prev }).catch(() => {});
                }
                showToast(err.message || '发起 AI 分析失败');
              }
              return;
            }
            if (
              action === 'promote_one' ||
              action === 'promote_dispatch_one' ||
              action === 'promote_dispatch_choose_one' ||
              action === 'redispatch_choose_one' ||
              action === 'batch_promote'
            ) {
              state.triage.detailMoreOpen = false;
              const isBatch = action === 'batch_promote';
              const forceAsk = action === 'promote_dispatch_choose_one' || action === 'redispatch_choose_one';
              const targetIds = isBatch ? [...state.triage.selectedIds] : [itemId].filter(Boolean);
              if (!targetIds.length) return showToast('请先选择工单');
              if (!isBatch && state.triage.noteSaveState === 'dirty' && state.triage.noteDraftItemId === itemId) {
                clearTimeout(triageNoteSaveTimer);
                await flushTriageNoteSave(itemId, state.triage.noteDraftText || '');
              }
              const dispatchNow =
                action === 'promote_dispatch_one' ||
                action === 'promote_dispatch_choose_one' ||
                action === 'redispatch_choose_one' ||
                isBatch;
              try {
                const firstItem = state.triage.items.find((x) => x.id === targetIds[0]);
                const wsPath = firstItem?.workspacePath || '';
                const res = await callUiAction('triage_promote', {
                  itemIds: targetIds,
                  dispatchNow: false,
                });
                if (Array.isArray(res.tasks)) state.tasks = res.tasks;
                if (Array.isArray(res.overviewTasks)) state.overviewTasks = res.overviewTasks;
                if (res.triageSummary) state.triageSummary = res.triageSummary;

                if (dispatchNow && res.taskId) {
                  const out = await dispatchTaskWithRouting({
                    taskId: res.taskId,
                    workspacePath: wsPath,
                    targetSelection: '',
                    forceAsk,
                  });
                  if (out?.launched && !out?.canceled) {
                    if (!state.triage.dispatchedItemIds) state.triage.dispatchedItemIds = new Set();
                    for (const tid of targetIds) state.triage.dispatchedItemIds.add(tid);
                    if (state.triage.activeDetail?.item && targetIds.includes(state.triage.activeDetail.item.id)) {
                      state.triage.activeDetail.item.linkedTaskDispatched = true;
                      state.triage.activeDetail.item.stageLabel = '已派发 · 待领取';
                    }
                  }
                  if (out?.toast) showToast(out.toast);
                } else {
                  showToast(res.reused ? `已关联已有看板任务 ${res.taskId}` : `已转入看板任务 ${res.taskId}`);
                }
                if (isBatch) state.triage.selectedIds.clear();
                await loadTriageInbox({ silent: true, keepSelection: true });
                if (!isBatch && state.triage.activeItemId === itemId) {
                  await selectTriageItem(itemId, { autoHydrate: false, silent: true });
                }
                if (!dispatchNow && res.taskId && typeof openTaskModal === 'function') openTaskModal(res.taskId, 'overview');
              } catch (err) {
                showToast(err.message || '转入看板失败');
              }
              return;
            }
            if (action === 'open_writeback_modal' || action === 'batch_writeback') {
              state.triage.detailMoreOpen = false;
              const targetIds = action === 'batch_writeback' ? [...state.triage.selectedIds] : [itemId].filter(Boolean);
              openTriageWritebackModal(targetIds);
              return;
            }
            return;
          }

          if (e.target.closest('input[type="checkbox"]')) return;
          const card = e.target.closest('[data-triage-select-id]');
          if (card) {
            const id = card.dataset.triageSelectId;
            if (id) {
              state.triage.narrowDetailOpen = true;
              document.getElementById('triageSplitShell')?.classList.add('is-narrow-detail');
              if (id !== state.triage.selectedItemId) {
                state.triage.selectedItemId = id;
                state.triage.activeDetail = null;
                state.triage.noteDrawerOpen = false;
                state.triage.detailMoreOpen = false;
                renderTriageQueueList();
                renderTriageDetailPane();
                loadTriageItemDetail(id, { hydrate: true, force: false, silent: false });
              }
            }
          }
        });

        // Writeback Modal Events
        const wbBackdrop = document.getElementById('triageWritebackBackdrop');
        wbBackdrop?.addEventListener('click', async (e) => {
          if (e.target === wbBackdrop || e.target.closest('[data-wb-close]')) {
            closeTriageWritebackModal();
            return;
          }
          const confirmBtn = e.target.closest('#btnConfirmTriageWriteback');
          if (confirmBtn) {
            const ids = state.triage.writebackModalIds || [];
            if (!ids.length) return;
            const statusVal = document.getElementById('wbStatusSelect')?.value || '';
            const assigneeVal = document.getElementById('wbAssigneeSelect')?.value || '';
            const commentVal = document.getElementById('wbCommentInput')?.value || '';
            confirmBtn.disabled = true;
            confirmBtn.textContent = '回写中…';
            try {
              const res = await callUiAction('triage_writeback', {
                itemIds: ids,
                status: statusVal || undefined,
                assignee: assigneeVal || undefined,
                comment: commentVal,
                markSynced: true,
              });
              if (res.triageSummary) state.triageSummary = res.triageSummary;
              closeTriageWritebackModal();
              if (ids.length > 1) state.triage.selectedIds.clear();
              await loadTriageInbox({ silent: false, keepSelection: true });
              if (res.failed > 0) {
                const firstErr = res.results?.find((r) => !r.ok)?.error || '';
                showToast(`回写完成：成功 ${res.succeeded}，失败 ${res.failed}（${firstErr}）`);
              } else {
                showToast(`已人工确认并回写 ${res.succeeded} 条外部工单`);
              }
            } catch (err) {
              confirmBtn.disabled = false;
              confirmBtn.textContent = '确认回写远端';
              showToast(err.message || '远端回写失败');
            }
          }
        });

        // Connector Editor Modal Events
        const connBackdrop = document.getElementById('connEditorBackdrop');
        connBackdrop?.addEventListener('change', (e) => {
          if (e.target?.id === 'connEditRemoteProjectSelect') {
            const editing = state.triage.editingConn;
            if (!editing) return;
            snapshotConnEditorFormIntoDraft();
            const opt = e.target.selectedOptions?.[0];
            editing.remoteProjectId = e.target.value;
            if (opt?.dataset?.name) {
              editing.remoteProjectName = opt.dataset.name;
              const nameInput = document.getElementById('connEditName');
              if (nameInput && !nameInput.value.trim()) {
                nameInput.value = opt.dataset.name;
                editing.name = opt.dataset.name;
              }
            }
            if (editing.remoteProjectId) {
              fetchStatusMapForEditor(editing.remoteProjectId, { silent: true });
            }
          }
        });

        connBackdrop?.addEventListener('click', async (e) => {
          if (e.target === connBackdrop || e.target.closest('[data-conn-modal-close]')) {
            closeConnectorEditorModal();
            return;
          }
          if (e.target.closest('#btnToggleManualProject')) {
            snapshotConnEditorFormIntoDraft();
            state.triage.manualRemoteProjectInput = !state.triage.manualRemoteProjectInput;
            renderConnectorEditorModal();
            return;
          }
          if (e.target.closest('#btnToggleManualWbStatus')) {
            snapshotConnEditorFormIntoDraft();
            state.triage.manualWritebackStatusInput = !state.triage.manualWritebackStatusInput;
            renderConnectorEditorModal();
            return;
          }
          if (e.target.closest('#btnFetchRemoteProjects') || e.target.closest('#btnRefreshRemoteProjects')) {
            const editing = state.triage.editingConn;
            if (!editing) return;
            snapshotConnEditorFormIntoDraft();
            await fetchRemoteProjectsForEditor({ silent: false });
            if (editing.remoteProjectId) {
              await fetchStatusMapForEditor(editing.remoteProjectId, { silent: true });
            }
            return;
          }
          if (e.target.closest('#btnTestConnEdit')) {
            const editing = state.triage.editingConn;
            if (!editing) return;
            snapshotConnEditorFormIntoDraft();
            state.triage.connTestState = { kind: 'info', text: '正在测试连通性…' };
            renderConnectorEditorModal();
            try {
              const res = await callUiAction('connector_test', {
                connectionId: editing.id || undefined,
                pluginId: editing.pluginId,
                config: editing.config,
                remoteProjectId: editing.remoteProjectId,
              });
              if (res.ok) {
                const bits = [
                  res.account ? `账号：${res.account}` : '',
                  res.projectCount ? `可见项目 ${res.projectCount} 个` : '',
                  res.remoteProjectName ? `已校验项目：${res.remoteProjectName}` : '',
                  res.message || '',
                  `${res.latencyMs || 0}ms`,
                ].filter(Boolean);
                state.triage.connTestState = { kind: 'ok', text: `✓ 连接成功（${bits.join(' · ')}）` };
                renderConnectorEditorModal();
                // Automatically hydrate project dropdown & status dropdown after successful test
                const plugin = (state.triage.plugins || []).find((p) => p.id === editing.pluginId);
                if (plugin?.capabilities?.includes('projects') && state.triage.remoteProjectsCache.length === 0) {
                  await fetchRemoteProjectsForEditor({ silent: true });
                }
                if (plugin?.capabilities?.includes('status_map')) {
                  await fetchStatusMapForEditor(editing.remoteProjectId, { silent: true });
                }
                return;
              } else {
                state.triage.connTestState = { kind: 'err', text: `✕ 连接失败：${res.error || '未知错误'}` };
              }
            } catch (err) {
              state.triage.connTestState = { kind: 'err', text: `✕ 测试异常：${err.message || String(err)}` };
            }
            renderConnectorEditorModal();
            return;
          }
          if (e.target.closest('#btnSaveConnEdit')) {
            const editing = state.triage.editingConn;
            if (!editing) return;
            snapshotConnEditorFormIntoDraft();
            try {
              const res = await callUiAction('connector_save', {
                id: editing.id || undefined,
                pluginId: editing.pluginId,
                name: editing.name,
                workspacePath: editing.workspacePath,
                remoteProjectId: editing.remoteProjectId,
                remoteProjectName: editing.remoteProjectName || '',
                autoSyncMinutes: editing.autoSyncMinutes,
                defaultWritebackStatus: editing.defaultWritebackStatus,
                enabled: editing.enabled !== false,
                config: editing.config,
              });
              state.triage.connections = res.connections || [];
              if (res.triageSummary) state.triageSummary = res.triageSummary;
              state.triage.loaded = false;
              closeConnectorEditorModal();
              updateTriageBadges();
              if (state.view === 'settings' && state.settingsTab === 'connectors') {
                renderSettingsPane();
              } else if (state.view === 'board' && state.layout === 'triage') {
                await loadTriageInbox({ silent: false, keepSelection: false });
              }
              showToast(`已保存连接「${res.connection?.name || ''}」`);
            } catch (err) {
              state.triage.connTestState = { kind: 'err', text: err.message || '保存连接失败' };
              renderConnectorEditorModal();
            }
          }
        });

        // Settings -> External Connectors Delegated Events
        const settingsContentEl = document.getElementById('settingsContent');
        settingsContentEl?.addEventListener('click', async (e) => {
          if (state.settingsTab !== 'connectors') return;

          if (e.target.closest('#btnReloadConnectorsCatalog')) {
            await loadConnectorsCatalog('');
            renderSettingsPane();
            showToast(`已扫描插件目录，共发现 ${state.triage.plugins.length} 个连接器`);
            return;
          }
          if (e.target.closest('#btnCopyConnectorsDir')) {
            if (typeof copyText === 'function' && state.triage.connectorsDir) {
              await copyText(state.triage.connectorsDir);
              showToast('已复制本地连接器目录路径');
            }
            return;
          }
          const newBtn = e.target.closest('[data-conn-new-plugin]');
          if (newBtn) {
            const pluginId = newBtn.dataset.connNewPlugin;
            const plugin = state.triage.plugins.find((p) => p.id === pluginId);
            const defaultWs =
              (state.selectedProject && state.selectedProject !== '__ALL__'
                ? state.selectedProject
                : state.projects[0]?.path) || '';
            openConnectorEditorModal({
              id: '',
              pluginId,
              name: '',
              workspacePath: defaultWs,
              remoteProjectId: '',
              remoteProjectName: '',
              autoSyncMinutes: 15,
              defaultWritebackStatus: plugin?.defaultWritebackStatus || 'resolved',
              enabled: true,
              config: {},
              fieldStatus: {},
            });
            return;
          }
          const editBtn = e.target.closest('[data-conn-edit]');
          if (editBtn) {
            const conn = state.triage.connections.find((c) => c.id === editBtn.dataset.connEdit);
            if (!conn) return;
            openConnectorEditorModal({
              ...conn,
              config: { ...(conn.config || {}) },
              fieldStatus: { ...(conn.fieldStatus || {}) },
            });
            return;
          }
          const delBtn = e.target.closest('[data-conn-delete]');
          if (delBtn) {
            const conn = state.triage.connections.find((c) => c.id === delBtn.dataset.connDelete);
            if (!conn) return;
            const ok = await uiConfirm(
              `确定删除连接「${conn.name}」吗？\n该连接在收件箱中的本地缓存工单将被清理（已转入主看板的任务卡不受影响）。`,
              { title: '删除外部连接', confirmText: '确认删除', danger: true }
            );
            if (!ok) return;
            try {
              const res = await callUiAction('connector_delete', { connectionId: conn.id });
              state.triage.connections = res.connections || [];
              if (res.triageSummary) state.triageSummary = res.triageSummary;
              state.triage.loaded = false;
              updateTriageBadges();
              renderSettingsPane();
              showToast('已删除连接实例');
            } catch (err) {
              showToast(err.message || '删除失败');
            }
            return;
          }
          const openInboxBtn = e.target.closest('[data-conn-open-inbox]');
          if (openInboxBtn) {
            const connId = openInboxBtn.dataset.connOpenInbox || '';
            state.view = 'board';
            state.layout = 'triage';
            state.triage.connectionFilter = connId;
            state.triage.loaded = true;
            renderBoardOrSettings(false);
            await loadTriageInbox({ silent: false, keepSelection: false });
            return;
          }
          const syncBtn = e.target.closest('[data-conn-sync]');
          if (syncBtn) {
            const connId = syncBtn.dataset.connSync;
            syncBtn.disabled = true;
            syncBtn.textContent = '同步中…';
            try {
              const res = await callUiAction('connector_sync', { connectionId: connId, full: false });
              await loadConnectorsCatalog('');
              if (res.triageSummary) state.triageSummary = res.triageSummary;
              renderSettingsPane();
              showToast(`同步完成，拉取 ${res.sync?.fetched || 0} 条更新`);
            } catch (err) {
              showToast(err.message || '同步失败');
              await loadConnectorsCatalog('');
              renderSettingsPane();
            }
          }
        });
      }

      initTriageAndConnectorEvents();
