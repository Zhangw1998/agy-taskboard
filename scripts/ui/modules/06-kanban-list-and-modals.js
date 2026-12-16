      /* =====================================================================
         Kanban Board: Equal Screen Split + Drag-and-Drop Columns
         ===================================================================== */
      function renderKanbanView(tasks) {
        const container = document.getElementById('kanbanView');
        const collapsedStrip = document.getElementById('collapsedStrip');
        const collapsedSet = getCollapsedSet();

        const grouped = {};
        for (const c of COLUMNS) grouped[c.key] = [];
        for (const t of tasks) {
          if (grouped[t.status]) grouped[t.status].push(t);
        }

        const collapsedCols = COLUMNS.filter((c) => collapsedSet.has(c.key));
        if (collapsedCols.length > 0) {
          collapsedStrip.classList.remove('hidden');
          collapsedStrip.innerHTML =
            `<span class="collapsed-bar-label">已收起列：</span>` +
            collapsedCols
              .map((col) => {
                const cnt = (grouped[col.key] || []).length;
                return `
                  <button type="button" class="collapsed-pill" data-col-toggle="${col.key}" title="点击展开「${col.label}」列">
                    <span class="status-dot ${col.dot}"></span>
                    <span>${col.label}</span>
                    <span class="mono-id">${cnt}</span>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:11px;height:11px;opacity:0.7;">
                      <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>
                    </svg>
                  </button>
                `;
              })
              .join('');
        } else {
          collapsedStrip.classList.add('hidden');
          collapsedStrip.innerHTML = '';
        }

        const expandedCols = COLUMNS.filter((c) => !collapsedSet.has(c.key));
        container.innerHTML = expandedCols
          .map((col) => {
            const items = grouped[col.key] || [];
            const quickAddHtml =
              col.key === 'pending'
                ? `<div class="quick-add-wrap">
                     <div class="quick-add-row">
                       <span class="quick-add-plus">+</span>
                       <input
                         id="quickAddTaskInput"
                         type="text"
                         class="quick-add-input"
                         value="${esc(state.quickAddDraft || '')}"
                         placeholder="新建任务（回车创建）…"
                       />
                       <button type="button" class="btn quick-add-expand-btn" data-quick-add-expand="1" title="展开完整新建面板 (N)">↗</button>
                     </div>

                   </div>`
                : '';
            return `
              <section class="column" data-drop-col="${col.key}">
                <div class="col-header">
                  <div class="col-title-group">
                    <span class="status-dot ${col.dot}"></span>
                    <span>${col.label}</span>
                    <span class="col-count">${items.length}</span>
                  </div>
                  <button type="button" class="btn col-collapse-btn" data-col-toggle="${col.key}" title="收起「${col.label}」列">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" style="width:13px;height:13px;">
                      <path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/>
                    </svg>
                  </button>
                </div>
                ${quickAddHtml}
                <div class="col-cards" data-col-key="${col.key}">
                  ${
                    items.length === 0
                      ? `<div class="col-empty">暂无任务</div>`
                      : items.map((t) => renderTaskCard(t)).join('')
                  }
                </div>
              </section>
            `;
          })
          .join('');
      }

      function getCompletedSourceMeta(source) {
        if (source === 'agent_confirmed') {
          return { label: 'AI 确认', tagClass: 'tag-purple' };
        }
        if (source === 'agent_auto') {
          return { label: '自动完成', tagClass: 'tag-info' };
        }
        if (source === 'ui') {
          return { label: '人工确认', tagClass: 'tag-success' };
        }
        return null;
      }

      function renderCompletedSourceBadgeHtml(t, inlineMargin = false) {
        if (t.status !== 'done') return '';
        const meta = getCompletedSourceMeta(t.completedSource || 'ui');
        if (!meta) return '';
        const tipParts = [`完结来源：${meta.label}`];
        if (t.completedNote) tipParts.push(`备注：${t.completedNote}`);
        if (t.completedAt) tipParts.push(`时间：${fmtTime(t.completedAt)}`);
        const styleAttr = inlineMargin ? ' style="margin-left:6px;"' : '';
        return `<span class="tag ${meta.tagClass}"${styleAttr} title="${esc(tipParts.join(' · '))}">${meta.label}</span>`;
      }

      function fmtDurationShort(startedMs) {
        const ts = Number(startedMs || 0);
        if (!ts) return '';
        const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
        if (diffSec < 60) return '刚刚';
        const mins = Math.floor(diffSec / 60);
        if (mins < 60) return `${mins}m`;
        const hrs = (mins / 60).toFixed(1).replace(/\.0$/, '');
        return `${hrs}h`;
      }

      function renderFileAnchorChipsHtml(files, maxCount = 2) {
        const list = Array.isArray(files) ? files.filter(Boolean) : [];
        if (list.length === 0) return '';
        const shown = list.slice(0, maxCount);
        const more = list.length - shown.length;
        return `<div class="card-file-list">${shown
          .map((fp) => {
            const shortName = fp.split('/').slice(-2).join('/');
            return `<span class="card-file-chip" title="涉及文件：${esc(fp)}">${esc(shortName)}</span>`;
          })
          .join('')}${more > 0 ? `<span class="card-file-chip" title="${esc(list.join('\n'))}">+${more}</span>` : ''}</div>`;
      }

      function renderTaskCard(t) {
        const isSelected = state.selectedIds.has(t.id);
        const justSynced = state.justSyncedIds.has(t.id);
        const showProj = state.selectedProject === '__ALL__';
        const awaitingPlan = isTaskAwaitingPlan(t);

        // Strict low-noise alert rule: ONLY show a colored pill when blocked or broken/urgent!
        let alertPill = '';
        if (t.waitingHuman) {
          alertPill = `<span class="calm-alert-pill calm-alert-warn" title="${esc(t.waitingReason || '需要人工协助')}">需协助</span>`;
        } else if (t.qualityGateStatus === 'failed' || t.reviewVerdict === 'request_changes') {
          alertPill = `<span class="calm-alert-pill calm-alert-danger">未通过</span>`;
        } else if (t.priority === 'urgent' && t.status !== 'done') {
          alertPill = `<span class="calm-alert-pill calm-alert-danger">紧急</span>`;
        }

        // Single quiet plain-text metadata line (no rainbow boxes, no paragraphs!)
        const metaParts = [`<span class="calm-meta-id">${esc(t.id)}</span>`];
        if (showProj && t.projectName) {
          metaParts.push(`<span>${esc(t.projectName)}</span>`);
        } else if (t.module) {
          metaParts.push(`<span>${esc(t.module)}</span>`);
        }

        const cardTags = Array.isArray(t.tags) ? t.tags.filter(Boolean) : [];
        if (cardTags.length > 0) {
          const firstTag = cardTags[0];
          const tagColor = getTagColorKey(firstTag);
          const extraCount = cardTags.length - 1;
          const tc = tagColorAttrs(tagColor);
          metaParts.push(
            `<span class="calm-inline-tag ${tc.cls}" ${tc.style ? `style="${tc.style}"` : ''} title="标签：${esc(cardTags.join(' · '))}"><span class="dtag-dot"></span><span>${esc(firstTag)}</span>${extraCount > 0 ? `<span style="opacity:0.65;font-size:11px;">+${extraCount}</span>` : ''}</span>`
          );
        }

        if (!t.dependenciesMet && t.status !== 'done') {
          metaParts.push(`<span class="calm-meta-danger">等前置</span>`);
        } else if (t.status === 'review' && !awaitingPlan && t.diffSummary?.filesChanged > 0) {
          const ds = t.diffSummary;
          const delta =
            ds.insertions || ds.deletions
              ? `+${ds.insertions || 0}/-${ds.deletions || 0}`
              : `${ds.filesChanged} 文件`;
          metaParts.push(`<span class="mono-id">${esc(delta)}</span>`);
        } else if (t.checklistTotal > 0 && t.status !== 'done') {
          metaParts.push(`<span class="mono-id">${esc(t.checklistSummary)}</span>`);
        } else if (t.status === 'in_progress') {
          const elapsed = fmtDurationShort(t.activeStartedAt || t.updatedAt);
          if (elapsed) metaParts.push(`<span>${esc(elapsed)}</span>`);
        }

        const metaHtml = metaParts.join('<span class="calm-meta-sep">·</span>');

        // Single primary action; secondary actions only reveal quietly on hover!
        let actionHtml = '';
        let revealOnHover = true;
        if (awaitingPlan) {
          revealOnHover = false;
          actionHtml = `<button type="button" class="btn btn-primary btn-xs" data-open-task="${esc(t.id)}" data-open-tab="plan">审方案</button>`;
        } else if (t.status === 'review') {
          revealOnHover = false;
          actionHtml = `<button type="button" class="btn btn-primary btn-xs" data-quick-complete="${esc(t.id)}" data-has-wt="${t.hasWorktree ? '1' : '0'}">${t.hasWorktree ? '合并' : '完成'}</button>`;
        } else if (t.status === 'pending' && t.dependenciesMet) {
          actionHtml = `<button type="button" class="btn btn-outline btn-xs" data-quick-dispatch="${esc(t.id)}">执行</button>`;
        } else if (t.status === 'done') {
          actionHtml = `<button type="button" class="btn btn-outline btn-xs" data-quick-revert="${esc(t.id)}">撤回</button>`;
        }

        return `
          <article class="task-card ${isSelected ? 'selected' : ''} ${justSynced ? 'just-synced' : ''}" draggable="true" data-card-id="${esc(t.id)}">
            <div class="calm-card-head">
              <div class="calm-card-title-wrap">
                ${state.batchMode ? `<input type="checkbox" data-select-id="${esc(t.id)}" ${isSelected ? 'checked' : ''} style="margin-top:3px;" />` : ''}
                <div class="calm-card-title">${esc(t.title)}</div>
              </div>
              ${alertPill}
            </div>
            <div class="calm-card-foot">
              <div class="calm-card-meta">${metaHtml}</div>
              ${
                actionHtml
                  ? `<div class="calm-card-actions ${revealOnHover ? 'reveal-on-hover' : ''}">${actionHtml}</div>`
                  : ''
              }
            </div>
          </article>
        `;
      }

      function renderListView(tasks) {
        const container = document.getElementById('listView');
        if (tasks.length === 0) {
          container.innerHTML = `<div class="col-empty" style="padding:48px 0;">暂无任务</div>`;
          return;
        }
        const sortBy = state.sortBy || 'priority_updated';
        const sortHeaderHtml = (colKey, label, widthStyle = '') => {
          const isAsc = sortBy === `${colKey}_asc`;
          const isDesc = sortBy === `${colKey}_desc` || (colKey === 'updated' && sortBy === 'priority_updated');
          const arrow = isAsc ? '↑' : isDesc ? '↓' : '';
          const activeCls = isAsc || isDesc ? 'th-sorted' : '';
          return `<th class="th-sortable ${activeCls}" data-sort-col="${colKey}"${widthStyle ? ` style="${widthStyle}"` : ''}>${label}${arrow ? `<span class="th-sort-arrow">${arrow}</span>` : ''}</th>`;
        };
        container.innerHTML = `
          <table class="ag-table" style="min-width:600px;">
            <thead>
              <tr>
                ${state.batchMode ? '<th style="width:36px;"></th>' : ''}
                ${sortHeaderHtml('id', '编号', 'width:110px;')}
                <th>任务</th>
                <th style="width:110px;">模块</th>
                ${sortHeaderHtml('status', '状态', 'width:104px;')}
                ${sortHeaderHtml('updated', '更新', 'width:96px;')}
              </tr>
            </thead>
            <tbody>
              ${tasks
                .map((t) => {
                  const alertNote = t.waitingHuman
                    ? `<span class="calm-alert-pill calm-alert-warn" style="margin-left:8px;">需协助</span>`
                    : t.priority === 'urgent' && t.status !== 'done'
                      ? `<span class="calm-alert-pill calm-alert-danger" style="margin-left:8px;">紧急</span>`
                      : '';
                  const rowTags = Array.isArray(t.tags) ? t.tags.filter(Boolean) : [];
                  const inlineTagsHtml =
                    rowTags.length > 0
                      ? `<span style="display:inline-flex;align-items:center;gap:8px;margin-left:10px;vertical-align:middle;">${rowTags
                          .slice(0, 2)
                          .map((tg) => {
                            const tc = tagColorAttrs(getTagColorKey(tg));
                            return `<span class="calm-inline-tag ${tc.cls}" ${tc.style ? `style="${tc.style}"` : ''}><span class="dtag-dot"></span><span>${esc(tg)}</span></span>`;
                          })
                          .join('')}${rowTags.length > 2 ? `<span style="font-size:11.5px;color:var(--ag-text-tertiary);">+${rowTags.length - 2}</span>` : ''}</span>`
                      : '';
                  return `
                <tr data-card-id="${esc(t.id)}" style="${t.status === 'done' ? 'opacity:0.6;' : ''}">
                  ${
                    state.batchMode
                      ? `<td><input type="checkbox" data-select-id="${esc(t.id)}" ${state.selectedIds.has(t.id) ? 'checked' : ''} /></td>`
                      : ''
                  }
                  <td class="mono-id cell-nowrap" style="color:var(--ag-text-tertiary);">${esc(t.id)}</td>
                  <td>
                    <span class="list-title-text">${esc(t.title)}</span>${inlineTagsHtml}${alertNote}
                  </td>
                  <td class="cell-nowrap" style="color:var(--ag-text-secondary);">${t.module ? esc(t.module) : '—'}</td>
                  <td class="cell-nowrap">${renderStatusPillHtml(t.status, isTaskAwaitingPlan(t))}</td>
                  <td class="cell-nowrap" style="color:var(--ag-text-tertiary);font-size:12.5px;">${fmtTime(t.updatedAt)}</td>
                </tr>
              `;
                })
                .join('')}
            </tbody>
          </table>
        `;
      }

      /* =====================================================================
         Split-Pane Task Composer Modal (Clear 4-Zone Hierarchy + Prominent DoD)
         ===================================================================== */
      const COMPOSER_CHECKLIST_PRESETS = [
        { short: '单元测试通过', text: '对应单元测试全部通过且零新增报错' },
        { short: '语法与构建零报错', text: '语法检查与本地构建零报错' },
        { short: '深浅主题与截图验证', text: '深浅主题显示正常并附上关键界面验证截图' },
        { short: '外部接口契约兼容', text: '现有调用方接口与边界行为保持向后兼容' },
      ];

      function appendChecklistLinesToComposer(rawText) {
        const c = state.composer;
        if (!c || !rawText) return 0;
        const lines = String(rawText)
          .split(/\r?\n/)
          .map((line) =>
            line
              .replace(/^\s*(?:[-*•+]|\d+[.)、])\s*(?:\[[ xX]\]\s*)?/, '')
              .trim()
          )
          .filter(Boolean);
        let added = 0;
        for (const line of lines) {
          const exists = c.checklist.some((item) => String(item).trim().toLowerCase() === line.toLowerCase());
          if (!exists) {
            c.checklist.push(line);
            added += 1;
          }
        }
        return added;
      }

      function openCreateModal(presetTplId = '', initialTitle = '', overviewTag = '') {
        const defaultWs =
          state.selectedProject !== '__ALL__'
            ? state.selectedProject
            : state.projects[0]?.path || '';
        const proj = state.projects.find((p) => p.path === defaultWs);
        const defModel = getDefaultModelSelectValue();
        const initialTags = overviewTag ? [overviewTag] : state.tagFilter ? [state.tagFilter] : [];

        state.composer = {
          overviewTag,
          workspacePath: defaultWs,
          module: state.moduleFilter && state.moduleFilter !== '__UNASSIGNED__' ? state.moduleFilter : '',
          templateId: '',
          appliedPrefix: '',
          title: String(initialTitle || '').trim(),
          description: '',
          prompt: '',
          editorMode: 'desc',
          showAdvanced: false,
          track: state.preferences.defaultTrack || 'fast',
          modelSelect: defModel,
          reasoningEffort: clampEffortForModel(defModel, state.preferences.defaultReasoningEffort || 'auto'),
          isolationMode: state.preferences.defaultIsolation || 'worktree',
          priority: state.priorityFilter || 'normal',
          tags: initialTags,
          externalSourceId: '',
          externalKey: '',
          specPath: proj?.defaultSpecPath || '',
          targetConversationId: '',
          cronExpr: '',
          blockedBy: [],
          checklist: [],
          runImmediately: false,
        };

        if (presetTplId) {
          applyTemplateToComposer(presetTplId);
        }

        document.getElementById('createBackdrop').classList.remove('hidden');
        renderCreateModal();
        setTimeout(() => {
          const inp = document.getElementById('composerTitleInput');
          if (inp) {
            inp.focus();
            if (inp.value) inp.setSelectionRange(inp.value.length, inp.value.length);
          }
        }, 20);
      }

      async function submitQuickAddTask(runImmediately = false) {
        const inp = document.getElementById('quickAddTaskInput');
        const rawTitle = String(inp ? inp.value : state.quickAddDraft || '').trim();
        if (!rawTitle) return;
        const defaultWs =
          state.selectedProject !== '__ALL__'
            ? state.selectedProject
            : state.projects[0]?.path || '';
        if (!defaultWs) {
          return showToast('请先添加或选择所属项目');
        }
        if (inp) inp.disabled = true;
        try {
          const res = await callUiAction('create_task', {
            workspacePath: defaultWs,
            module: state.moduleFilter && state.moduleFilter !== '__UNASSIGNED__' ? state.moduleFilter : undefined,
            tags: state.tagFilter ? [state.tagFilter] : undefined,
            title: rawTitle,
            priority: state.priorityFilter || 'normal',
          });
          state.quickAddDraft = '';
          if (inp) {
            inp.value = '';
            inp.disabled = false;
          }
          let dispatchToast = '';
          if (runImmediately && res.task) {
            const dRes = await dispatchTaskWithRouting({
              taskId: res.task.id,
              workspacePath: res.task.workspacePath,
              targetSelection: res.task.targetConversationId || '',
            });
            dispatchToast = dRes.toast || '';
          }
          await refreshSnapshot(true);
          setTimeout(() => document.getElementById('quickAddTaskInput')?.focus(), 10);
          showToast(runImmediately ? dispatchToast || `已创建任务 ${res.task.id}` : `已创建 ${res.task.id}`);
        } catch (err) {
          if (inp) inp.disabled = false;
          showToast(err.message);
        }
      }

      function stripAnyTemplatePrefix(rawTitle, prevAppliedPrefix) {
        let s = String(rawTitle || '');
        if (prevAppliedPrefix) {
          const pTrim = prevAppliedPrefix.trim();
          if (pTrim && s.trimStart().startsWith(pTrim)) {
            s = s.trimStart().slice(pTrim.length).trimStart();
          }
        }
        s = s.replace(/^(?:(?:feat|fix|refactor|ui|docs|chore):\s*)+/i, '');
        return s.trim();
      }

      function applyTemplateToComposer(tplId) {
        const c = state.composer;
        if (!c) return;

        const baseTitle = stripAnyTemplatePrefix(c.title, c.appliedPrefix);
        c.templateId = tplId;

        if (!tplId) {
          c.appliedPrefix = '';
          c.title = baseTitle;
          c.modelSelect = getDefaultModelSelectValue();
          c.reasoningEffort = clampEffortForModel(c.modelSelect, state.preferences.defaultReasoningEffort || 'auto');
          c.description = '';
          c.prompt = '';
          c.checklist = [];
          c.tags = c.overviewTag ? [c.overviewTag] : state.tagFilter ? [state.tagFilter] : [];
          return;
        }

        const tpl = state.templates.find((x) => x.id === tplId);
        if (!tpl) return;

        const nextPrefix = String(tpl.titlePrefix || '');
        c.appliedPrefix = nextPrefix;
        c.title = nextPrefix ? (baseTitle ? `${nextPrefix}${baseTitle}` : '') : baseTitle;

        c.track = tpl.track;
        c.modelSelect =
          tpl.modelSelectValue && tpl.modelSelectValue !== 'auto'
            ? tpl.modelSelectValue
            : getDefaultModelSelectValue();
        c.reasoningEffort = clampEffortForModel(
          c.modelSelect,
          tpl.reasoningEffort && tpl.reasoningEffort !== 'auto'
            ? tpl.reasoningEffort
            : state.preferences.defaultReasoningEffort || 'auto'
        );
        c.isolationMode = tpl.isolationMode;
        c.priority = tpl.priority;
        c.description = tpl.description || '';
        c.prompt = tpl.prompt || '';
        c.checklist = [...(tpl.checklist || [])];
        c.tags = [...new Set([c.overviewTag, ...(tpl.tags || [])].filter(Boolean))];
      }

      function syncComposerDomInputs() {
        const c = state.composer;
        if (!c) return;
        const tEl = document.getElementById('composerTitleInput');
        if (tEl) c.title = tEl.value;
        const mEl = document.getElementById('composerModuleInput');
        if (mEl) c.module = mEl.value;
        const source = document.getElementById('composerExternalSource');
        const key = document.getElementById('composerExternalKey');
        if (source && key) {
          c.externalSourceId = source.value.trim();
          c.externalKey = key.value.trim();
        }
        const edEl = document.getElementById('composerMainTextarea');
        if (edEl && c.editorMode !== 'preview') {
          c.description = edEl.value;
        }
        const pEl = document.getElementById('composerPromptInput');
        if (pEl) {
          c.prompt = pEl.value;
        }
        document.querySelectorAll('#createModal .composer-chk-item-input[data-edit-chk-idx]').forEach((inp) => {
          const idx = Number(inp.dataset.editChkIdx);
          if (Number.isInteger(idx) && idx >= 0 && idx < c.checklist.length) {
            c.checklist[idx] = inp.value;
          }
        });
      }

      function renderCreateModal() {
        const c = state.composer;
        if (!c) return;
        const modal = document.getElementById('createModal');
        const activeProj = state.projects.find((p) => p.path === c.workspacePath);
        const sessions = activeProj?.recentSessions || [];
        const specFiles = activeProj?.specFiles || [];
        const selectedTpl = state.templates.find((x) => x.id === c.templateId);
        const candidateDeps = state.tasks.filter(
          (x) => x.workspacePath === c.workspacePath && x.status !== 'done' && !c.blockedBy.includes(x.id)
        );
        const composerEffortDisabled = getEffortsForModel(c.modelSelect).length <= 1;
        const advConfiguredCount = [
          c.blockedBy.length > 0,
          Boolean(c.cronExpr),
          Boolean(c.targetConversationId),
          Boolean(c.prompt && c.prompt.trim()),
          Boolean(c.specPath && c.specPath.toLowerCase() !== 'agents.md'),
        ].filter(Boolean).length;
        const showAdv = Boolean(c.showAdvanced || advConfiguredCount > 0);
        const existingChkSet = new Set(c.checklist.map((item) => String(item || '').trim().toLowerCase()));

        modal.innerHTML = `
          <!-- Zone 1: Elevated Header -->
          <div class="composer-header">
            <div class="composer-header-left" style="flex-wrap:wrap;gap:10px;">
              <span style="font-weight:700;font-size:15.5px;color:var(--ag-text-primary);">新建任务</span>
              <div class="divider-v"></div>
              <div style="display:inline-flex;align-items:center;gap:7px;">
                <span style="font-size:12.5px;font-weight:500;color:var(--ag-text-secondary);">所属项目</span>
                <select id="composerWsSelect" class="ag-select" style="height:32px;font-size:13px;background-color:var(--tb-control-bg);min-width:150px;">
                  ${
                    state.projects.length === 0
                      ? `<option value="">请先添加项目</option>`
                      : state.projects
                          .map(
                            (p) =>
                              `<option value="${esc(p.path)}" ${p.path === c.workspacePath ? 'selected' : ''}>${esc(p.name)}</option>`
                          )
                          .join('')
                  }
                </select>
              </div>
              ${
                activeProj && !activeProj.hasAgentsMd
                  ? `<button type="button" class="btn btn-xs btn-outline" id="composerInitSpecBtn">+ 初始化 AGENTS.md</button>`
                  : ''
              }
            </div>
            <button type="button" class="btn btn-icon" id="closeCreateBtn" title="关闭 (Esc)">✕</button>
          </div>

          <!-- Zone 2 & Zone 3: Split Primary Canvas + Recessed Property Sidebar -->
          <div class="composer-split">
            <div class="composer-main">
              <!-- Scenario Template Bar -->
              <div class="composer-tpl-strip">
                <div class="composer-tpl-head">
                  <div style="display:flex;align-items:center;justify-content:space-between;width:100%;gap:8px;"><span class="composer-tpl-label">场景模板</span><button type="button" class="btn btn-xs btn-ghost-link" id="composerOpenCatalogBtn" title="打开模板与预设标签库">管理模板 / 标签</button></div>
                  <div class="tpl-pills-row" style="gap:6px;">
                    <button type="button" class="tpl-pill ${!c.templateId ? 'active' : ''}" style="height:28px;font-size:12.5px;padding:0 12px;" data-pick-tpl="">空白</button>
                    ${state.templates
                      .map(
                        (tpl) => `
                      <button type="button" class="tpl-pill ${c.templateId === tpl.id ? 'active' : ''}" style="height:28px;font-size:12.5px;padding:0 12px;" data-pick-tpl="${esc(tpl.id)}" title="${esc(tpl.summary || '')}">
                        ${esc(tpl.name)}
                      </button>`
                      )
                      .join('')}
                  </div>
                </div>
                ${
                  selectedTpl?.summary
                    ? `<div class="tpl-hint-line">已套用「${esc(selectedTpl.name)}」：${esc(selectedTpl.summary)}</div>`
                    : ''
                }
              </div>

              <!-- Prominent Task Title Card -->
              <div class="composer-title-card">
                <div class="composer-field-head">
                  <label class="composer-field-label" for="composerTitleInput">
                    <span>任务标题</span>
                    <span class="composer-req-badge">必填</span>
                  </label>

                </div>
                <input
                  id="composerTitleInput"
                  type="text"
                  class="composer-title-box"
                  value="${esc(c.title)}"
                  placeholder="要做什么？"
                />
              </div>

              <!-- Section Card 1: Task Description -->
              <div class="section-card">
                <div class="section-card-head">
                  <div class="section-card-title">
                    <span>任务说明</span>
                    <span style="font-size:12px;font-weight:400;color:var(--ag-text-tertiary);">可选 · 支持 Markdown</span>
                  </div>
                  <div class="editor-tabs">
                    <button type="button" class="editor-tab ${c.editorMode !== 'preview' ? 'active' : ''}" data-ed-mode="desc">编辑</button>
                    <button type="button" class="editor-tab ${c.editorMode === 'preview' ? 'active' : ''}" data-ed-mode="preview">预览</button>
                  </div>
                </div>
                ${
                  c.editorMode === 'preview'
                    ? `<div class="section-card-body md-view" style="min-height:160px;">${renderMarkdownSafe(c.description)}</div>`
                    : `<textarea
                         id="composerMainTextarea"
                         class="editor-textarea"
                         style="min-height:160px;padding:13px 16px;background:var(--ag-bg-editor);"
                         placeholder="写清楚背景、期望效果或涉及的文件路径（可选）…"
                       >${esc(c.description)}</textarea>`
                }
              </div>

              <!-- Section Card 2: Acceptance Criteria -->
              <div class="section-card composer-checklist-card">
                <div class="section-card-head">
                  <div class="section-card-title">
                    <span>验收标准</span>
                  </div>
                  <div style="display:flex;align-items:center;gap:8px;">
                    ${
                      c.checklist.length > 0
                        ? `<span class="composer-chk-badge">${c.checklist.length} 项</span>
                           <button type="button" class="btn btn-xs" id="composerClearChkBtn" style="color:var(--ag-text-tertiary);">清空</button>`
                        : `<span style="font-size:12px;color:var(--ag-text-tertiary);">可选</span>`
                    }
                  </div>
                </div>
                <div class="composer-chk-body">
                  <div class="composer-chk-input-row">
                    <input
                      id="composerNewChkInput"
                      type="text"
                      class="composer-chk-input"
                      placeholder="输入一条完成标准，回车添加…"
                    />
                    <button type="button" class="btn btn-outline" id="composerAddChkBtn" style="height:38px;padding:0 14px;font-weight:600;">添加</button>
                  </div>

                  <div class="composer-chk-presets">
                    <span class="composer-chk-preset-label">快捷添加：</span>
                    ${COMPOSER_CHECKLIST_PRESETS.map((preset) => {
                      const isAdded = existingChkSet.has(preset.text.toLowerCase());
                      return `<button type="button" class="composer-chk-preset-btn ${isAdded ? 'is-added' : ''}" data-preset-chk="${esc(preset.text)}" title="${isAdded ? '点击移除该条验收条件' : `点击添加：${esc(preset.text)}`}">
                        <span>${isAdded ? '✓' : '+'}</span>
                        <span>${esc(preset.short)}</span>
                      </button>`;
                    }).join('')}
                  </div>

                  ${
                    c.checklist.length > 0
                      ? `<div class="composer-chk-list">
                           ${c.checklist
                             .map(
                               (item, idx) => `
                             <div class="composer-chk-item">
                               <span class="composer-chk-index">${idx + 1}</span>
                               <input
                                 type="text"
                                 class="composer-chk-item-input"
                                 data-edit-chk-idx="${idx}"
                                 value="${esc(item)}"
                                 title="点击直接修改"
                               />
                               <button type="button" class="btn chk-del-btn" data-rm-chk="${idx}" title="移除" style="opacity:0.75;">✕</button>
                             </div>`
                             )
                             .join('')}
                         </div>`
                      : `<div class="composer-chk-empty">不填也可直接创建；如需明确完成标准，可逐条添加（如：单测全部通过）。</div>`
                  }
                </div>
              </div>
            </div>

            <!-- Right Compact Property Sidebar -->
            <aside class="composer-side">
              <div class="side-group-card">
                <div class="side-field-stack">
                  <label>执行方式</label>
                  <div class="composer-seg-grid">
                    <button type="button" class="composer-seg-btn ${c.track === 'fast' ? 'active' : ''}" data-pick-track="fast">直接改代码</button>
                    <button type="button" class="composer-seg-btn ${c.track === 'slow' ? 'active-info' : ''}" data-pick-track="slow">先给方案</button>
                  </div>
                  <span style="font-size:11.8px;color:var(--ag-text-tertiary);line-height:1.4;">
                    ${c.track === 'slow' ? 'AI 先写实施方案，你通过后再改代码' : 'AI 直接修改代码并提交结果'}
                  </span>
                </div>

                <div class="side-field-stack">
                  <label>优先级</label>
                  <div class="composer-prio-grid">
                    <button type="button" class="composer-seg-btn ${c.priority === 'normal' ? 'active' : ''}" data-pick-prio="normal">普通</button>
                    <button type="button" class="composer-seg-btn ${c.priority === 'urgent' ? 'active-urgent' : ''}" data-pick-prio="urgent">紧急</button>
                    <button type="button" class="composer-seg-btn ${c.priority === 'low' ? 'active' : ''}" data-pick-prio="low">低优</button>
                  </div>
                </div>

                <div class="prop-list" style="padding-top:6px;border-top:1px solid var(--ag-border-secondary);">
                  <div class="prop-row">
                    <span class="prop-row-label">AI 模型</span>
                    <select id="composerModelSelect" class="ag-select">
                      ${buildModelSelectOptionsHtml(c.modelSelect)}
                    </select>
                  </div>
                  <div class="prop-row">
                    <span class="prop-row-label">思考深度</span>
                    <select id="composerEffortSelect" class="ag-select" ${composerEffortDisabled ? 'disabled' : ''}>
                      ${buildEffortSelectOptionsHtml(c.modelSelect, c.reasoningEffort)}
                    </select>
                  </div>
                  <div class="prop-row">
                    <span class="prop-row-label">工作目录</span>
                    <select id="composerIsoSelect" class="ag-select">
                      <option value="worktree" ${c.isolationMode === 'worktree' ? 'selected' : ''}>独立分支</option>
                      <option value="direct" ${c.isolationMode === 'direct' ? 'selected' : ''}>当前目录</option>
                    </select>
                  </div>
                </div>
              </div>

              <div class="side-group-card">
                <div class="side-field-stack">
                  <label for="composerModuleInput">所属模块</label>
                  <input
                    id="composerModuleInput"
                    type="text"
                    list="composerModuleDatalist"
                    class="ag-input ag-input-full"
                    style="height:33px;font-size:13px;background:var(--tb-control-bg);"
                    maxlength="24"
                    placeholder="留空自动识别"
                    value="${esc(c.module || '')}"
                  />
                  <datalist id="composerModuleDatalist">
                    ${getKnownModulesForWorkspace(c.workspacePath)
                      .map((m) => `<option value="${esc(m)}"></option>`)
                      .join('')}
                  </datalist>
                </div>

                <div class="side-field-stack">
                  <div style="display:flex;align-items:center;justify-content:space-between;">
                    <label>标签</label>
                    <span style="font-size:11.5px;color:var(--ag-text-tertiary);">${c.tags.length}/6</span>
                  </div>
                  ${renderTagPickerHtml(c.tags, 'composer')}
                </div>
                ${c.tags.some(tag => /^外部\s*bug$/i.test(tag)) ?
                  `<div class="side-field-stack">
                    <label for="composerExternalSource">工单来源</label>
                    <input class="ag-input ag-input-full" id="composerExternalSource" placeholder="如客服工单" maxlength="80" value="${esc(c.externalSourceId)}">
                    <label for="composerExternalKey">工单编号</label>
                    <input class="ag-input ag-input-full" id="composerExternalKey" placeholder="如 ANDROID-337" maxlength="120" value="${esc(c.externalKey)}">
                  </div>` : ''}
              </div>

              <div class="side-group-card">
                <button type="button" class="composer-adv-toggle" data-toggle-composer-adv="1" style="${showAdv ? 'padding-bottom:8px;border-bottom:1px solid var(--ag-border-secondary);' : ''}">
                  <span>更多设置</span>
                  <span style="font-size:12px;font-weight:500;color:${advConfiguredCount > 0 ? 'var(--ag-info-fg)' : 'var(--ag-text-tertiary)'};">
                    ${advConfiguredCount > 0 ? `已设 ${advConfiguredCount} 项 · ` : ''}${showAdv ? '收起 ▴' : '展开 ▾'}
                  </span>
                </button>
                ${
                  showAdv
                    ? `<div class="prop-list">
                         <div class="prop-row">
                           <span class="prop-row-label">关联规范</span>
                           <select id="composerSpecSelect" class="ag-select" style="width:192px;max-width:192px;">
                             <option value="" ${!c.specPath ? 'selected' : ''}>不绑定</option>
                             ${specFiles
                               .map(
                                 (sf) =>
                                   `<option value="${esc(sf)}" ${c.specPath === sf ? 'selected' : ''}>${esc(sf)}</option>`
                               )
                               .join('')}
                           </select>
                         </div>
                         <div class="prop-row">
                           <span class="prop-row-label">派发会话</span>
                           <select id="composerConvSelect" class="ag-select" style="width:192px;max-width:192px;">
                             ${buildDispatchTargetOptionsHtml(c.workspacePath, c.targetConversationId)}
                           </select>
                         </div>
                         <div class="prop-row">
                           <span class="prop-row-label">定时重复</span>
                           <select id="composerCronSelect" class="ag-select" style="width:192px;max-width:192px;">
                             ${buildCronSelectOptionsHtml(c.cronExpr)}
                           </select>
                         </div>
                       </div>

                       <div class="side-field-stack" style="padding-top:6px;border-top:1px solid var(--ag-border-secondary);">
                         <label>前置依赖 (${c.blockedBy.length})</label>
                         ${
                           c.blockedBy.length > 0
                             ? `<div class="dep-pills">
                                  ${c.blockedBy
                                    .map(
                                      (depId) => `
                                    <span class="dep-pill">
                                      <span class="issue-key">${esc(depId)}</span>
                                      <span style="cursor:pointer;opacity:0.7;" data-composer-rm-dep="${esc(depId)}">✕</span>
                                    </span>`
                                    )
                                    .join('')}
                                </div>`
                             : ''
                         }
                         <select id="composerAddDepSelect" class="ag-select">
                           <option value="">+ 选择需先完成的同项目任务…</option>
                           ${candidateDeps
                             .map((d) => `<option value="${esc(d.id)}">${esc(d.id)} · ${esc(d.title)}</option>`)
                             .join('')}
                         </select>
                       </div>

                       <div class="side-field-stack" style="padding-top:6px;border-top:1px solid var(--ag-border-secondary);">
                         <label for="composerPromptInput">补充执行要求（可选）</label>
                         <textarea
                           id="composerPromptInput"
                           class="ag-textarea"
                           style="min-height:68px;padding:9px 11px;font-size:13px;background:var(--tb-control-bg);"
                           placeholder="如：修改后务必运行指定测试命令…"
                         >${esc(c.prompt || '')}</textarea>
                       </div>`
                    : ''
                }
              </div>
            </aside>
          </div>

          <!-- Zone 4: Full-Width Unified Footer -->
          <div class="modal-footer">
            <span style="font-size:12.5px;color:var(--ag-text-tertiary);">
              快捷键：<strong style="color:var(--ag-text-secondary);font-weight:600;">⌘ + Enter</strong> 创建任务 · <strong style="color:var(--ag-text-secondary);font-weight:600;">⇧ + ⌘ + Enter</strong> 创建并执行
            </span>
            <div style="display:flex;align-items:center;gap:10px;">
              <button type="button" class="btn btn-outline btn-md" id="cancelCreateBtn">取消</button>
              <button type="button" class="btn btn-primary btn-md" id="submitCreateBtn">创建任务</button>
              <button type="button" class="btn btn-run-now btn-md" id="submitCreateAndRunBtn" title="创建卡片并立即拉起后台对话开始执行">
                <svg viewBox="0 0 24 24" fill="currentColor" style="width:11.5px;height:11.5px;"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>
                <span>创建并立即执行</span>
              </button>
            </div>
          </div>
        `;
        TaskboardMarkdown.runPostRender(modal);
      }

      async function submitComposerTask(overrideRunImmediately = null) {
        const c = state.composer;
        if (!c) return;
        syncComposerDomInputs();
        const pendingChk = document.getElementById('composerNewChkInput')?.value.trim();
        if (pendingChk) appendChecklistLinesToComposer(pendingChk);
        c.checklist = c.checklist.map((item) => String(item || '').trim()).filter(Boolean);

        const pendingTag = document.getElementById('composerCustomTagInput')?.value.trim();
        if (pendingTag) c.tags = addTagToList(c.tags, pendingTag);

        const title = c.title.trim();
        const isExternalBug = c.tags.some(tag => /^外部\s*bug$/i.test(tag));
        if (isExternalBug && (!c.externalSourceId || !c.externalKey)) return showToast('请填写来源和原始编号，便于去重。');
        if (!c.workspacePath) return showToast('请先选择所属项目');
        if (!title) {
          document.getElementById('composerTitleInput')?.focus();
          return showToast('请输入任务标题');
        }

        const runNow =
          overrideRunImmediately !== null ? Boolean(overrideRunImmediately) : Boolean(c.runImmediately);

        try {
          const res = await callUiAction('create_task', {
            workspacePath: c.workspacePath,
            module: c.module ? c.module.trim() : undefined,
            templateId: c.templateId || undefined,
            externalSourceId: isExternalBug ? c.externalSourceId : undefined,
            externalKey: isExternalBug ? c.externalKey : undefined,
            title,
            tags: c.tags && c.tags.length > 0 ? c.tags : undefined,
            description: c.description,
            prompt: c.prompt,
            specPath: c.specPath || '',
            track: c.track,
            model: c.modelSelect,
            reasoningEffort: c.reasoningEffort,
            isolationMode: c.isolationMode,
            priority: c.priority,
            targetConversationId: c.targetConversationId || undefined,
            cronExpr: c.cronExpr || undefined,
            blockedBy: c.blockedBy,
            checklist: c.checklist,
          });
          document.getElementById('createBackdrop').classList.add('hidden');
          state.composer = null;

          let dispatchToast = '';
          if (runNow && res.task) {
            const dRes = await dispatchTaskWithRouting({
              taskId: res.task.id,
              workspacePath: res.task.workspacePath,
              targetSelection: res.task.targetConversationId || '',
            });
            dispatchToast = dRes.toast || '';
          }
          await refreshSnapshot(true);
          showToast(runNow ? dispatchToast || `已创建任务 ${res.task.id}` : `已创建任务 ${res.task.id}`);
        } catch (err) {
          showToast(err.message);
        }
      }

      /* =====================================================================
         Spacious Centered Task Detail Modal (Clear 4-Zone Architecture)
         ===================================================================== */
      async function openTaskModal(taskId, preferredTab = 'overview') {
        const reqSeq = (state.detailReqSeq || 0) + 1;
        state.detailReqSeq = reqSeq;

        // 0ms 即时反馈：先展示轻量弹窗骨架，避免 RPC 往返期间像没点到
        const backdrop = document.getElementById('detailBackdrop');
        const modal = document.getElementById('detailModal');
        const summary = currentRows().find((x) => x.id === taskId);
        if (backdrop && modal) {
          modal.innerHTML = `
            <div class="detail-hero-header">
              <div class="detail-hero-top">
                <div class="detail-hero-badges">
                  <span class="hero-issue-key">${esc(taskId)}</span>
                  ${summary?.status ? renderStatusPillHtml(summary.status, isTaskAwaitingPlan(summary)) : ''}
                </div>
                <div class="detail-hero-actions">
                  <button type="button" class="btn btn-icon" id="closeDetailModalBtn" title="关闭 (Esc)">✕</button>
                </div>
              </div>
              <div style="font-size:19px;font-weight:620;color:var(--ag-text-primary);margin-top:4px;">${esc(summary?.title || '加载中…')}</div>
            </div>
            <div style="padding:48px 24px;text-align:center;color:var(--ag-text-tertiary);font-size:13.5px;">正在读取内容…</div>
          `;
          backdrop.classList.remove('hidden');
        }

        try {
          const res = await callUiAction('detail', { taskId });
          if (reqSeq !== state.detailReqSeq) return;
          if (backdrop && backdrop.classList.contains('hidden')) return;

          state.activeTask = res.task;
          if (res.modelCatalog) state.modelCatalog = res.modelCatalog;
          state.detailTab = preferredTab;
          // Default to rich Markdown reading view when task already has description text!
          state.detailDescPreview = Boolean(res.task?.description && res.task.description.trim());
          state.detailPromptEditing = false;
          state.detailDirty = false;
          state.specRawMode = false;
          state.diffCache = null;
          state.diffShowAllFiles = false;
          state.diffShowRawPatch = false;
          state.diffExpandedFiles = new Set();
          state.specCache = null;
          state.artifactPreviews = {};
          state.artifactsLoadedForTaskId = '';
          const defaultExpandArtifacts = Boolean(state.preferences?.expandUiArtifactsByDefault);
          state.artifactGroupExpanded = {
            heatmap: defaultExpandArtifacts,
            device: defaultExpandArtifacts,
          };
          renderDetailModal();
          if (preferredTab === 'diff') {
            loadTaskDiff(taskId);
            if (defaultExpandArtifacts) {
              loadTaskArtifacts(state.activeTask);
            }
          }
          if (preferredTab === 'spec') loadTaskSpec();
        } catch (err) {
          if (reqSeq !== state.detailReqSeq) return;
          if (backdrop && !state.activeTask) backdrop.classList.add('hidden');
          showToast(err.message || '读取任务详情失败');
        }
      }

      function classifyArtifactImageGroup(label = '', rawPath = '', explicitCategory = '') {
        const norm = String(explicitCategory || '').trim().toLowerCase();
        if (norm === 'heatmap' || norm === 'diff' || norm === 'comparison' || norm === 'parity') return 'heatmap';
        if (norm === 'screenshot' || norm === 'preview' || norm === 'device' || norm === 'real_device' || norm === 'real-device') {
          return 'device';
        }
        const text = `${String(label || '')} ${String(rawPath || '')}`.toLowerCase();
        const isDiffPath =
          /(?:^|[\\/])diffs[\\/]/.test(text) ||
          /(?:^|[_\-\s/])diff\.(?:png|jpe?g|webp|gif|svg)\b/.test(text) ||
          /(?:heatmap|visual[_\-]?diff|parity[_\-]?diff)/.test(text);
        const isDiffLabel = /(对比|热力图|三联|视觉差异|ssim|heatmap|\bdiff\b)/.test(text);
        return isDiffPath || isDiffLabel ? 'heatmap' : 'device';
      }

      function normalizeArtifactEntries(rawArtifacts) {
        if (!Array.isArray(rawArtifacts)) return [];
        const imgExts = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'];
        return rawArtifacts
          .map((item, idx) => {
            if (typeof item === 'string') {
              const trimmed = item.trim();
              if (!trimmed) return null;
              const sep = trimmed.indexOf('::');
              const label = sep > 0 ? trimmed.slice(0, sep).trim() : trimmed.split('/').pop() || trimmed;
              const p = sep > 0 ? trimmed.slice(sep + 2).trim() : trimmed;
              const lower = p.toLowerCase();
              const isImg = imgExts.some((e) => lower.endsWith(e));
              return {
                key: `art-${idx}-${p}`,
                label,
                path: p,
                resolvedPath: p,
                kind: isImg ? 'image' : lower.endsWith('.html') || lower.endsWith('.htm') ? 'html_report' : 'file',
                category: isImg ? classifyArtifactImageGroup(label, p, '') : '',
                assetId: '',
                byteSize: 0,
              };
            }
            if (item && typeof item === 'object') {
              const p = String(item.path || item.resolvedPath || '');
              const assetId = String(item.assetId || '');
              const kind = item.kind || (assetId ? 'image' : 'file');
              const label = String(item.label || p.split('/').pop() || '产物');
              return {
                key: assetId || `art-${idx}-${p}`,
                label,
                path: p,
                resolvedPath: String(item.resolvedPath || p),
                kind,
                category: kind === 'image' ? classifyArtifactImageGroup(label, p || item.resolvedPath, item.category || item.group) : '',
                assetId,
                byteSize: Number(item.byteSize || 0),
              };
            }
            return null;
          })
          .filter(Boolean);
      }

      async function loadTaskArtifacts(task, force = false) {
        if (!task) return;
        const latestExec = task.executions?.[0];
        const entries = normalizeArtifactEntries(latestExec?.report?.artifacts).filter((a) => a.kind === 'image');
        if (entries.length === 0) {
          state.artifactPreviews = {};
          state.artifactsLoadedForTaskId = '';
          return;
        }
        const artSig = entries.map((a) => `${a.key}:${a.byteSize || 0}`).join('|');
        const sig = `${task.id}:${latestExec?.id || ''}:${artSig}`;
        if (!force && state.artifactsLoadedForTaskId === sig) return;
        state.artifactsLoadedForTaskId = sig;
        try {
          const res = await callUiAction(
            'read_artifacts',
            {
              workspacePath: task.workspacePath,
              items: entries.map((a) => ({
                key: a.key,
                assetId: a.assetId,
                path: a.path,
                resolvedPath: a.resolvedPath,
              })),
            },
            15000
          );
          if (res?.previews) {
            state.artifactPreviews = { ...res.previews };
            renderDetailModal(true);
          } else if (state.artifactsLoadedForTaskId === sig) {
            state.artifactsLoadedForTaskId = '';
          }
        } catch {
          if (state.artifactsLoadedForTaskId === sig) {
            state.artifactsLoadedForTaskId = '';
          }
        }
      }

      function buildLightboxGalleryItems() {
        const latestExec = state.activeTask?.executions?.[0];
        const images = normalizeArtifactEntries(latestExec?.report?.artifacts).filter((a) => a.kind === 'image');
        const ordered = [
          ...images.filter((a) => a.category === 'heatmap'),
          ...images.filter((a) => a.category !== 'heatmap'),
        ];
        return ordered
          .map((art) => {
            const prev = state.artifactPreviews[art.key];
            if (!prev?.ok || !prev.dataUrl) return null;
            return {
              key: art.key,
              label: art.label,
              path: art.resolvedPath || art.path,
              category: art.category,
              dataUrl: prev.dataUrl,
            };
          })
          .filter(Boolean);
      }

      function renderLightboxCurrent() {
        const items = state.lightboxItems || [];
        const idx = state.lightboxIndex;
        const item = items[idx];
        if (!item) return;

        const groupBadge = document.getElementById('lightboxGroupBadge');
        if (groupBadge) {
          if (item.category === 'heatmap' || item.category === 'device') {
            groupBadge.textContent = item.category === 'heatmap' ? '🔍 视觉对比' : '🖼️ 界面截图';
            groupBadge.classList.remove('hidden');
          } else {
            groupBadge.classList.add('hidden');
          }
        }
        document.getElementById('lightboxTitle').textContent = item.label || 'UI 验证截图';
        const pathEl = document.getElementById('lightboxPath');
        pathEl.textContent = item.path || '';
        const copyBtn = document.getElementById('lightboxCopyPathBtn');
        copyBtn.dataset.copyPath = item.path || '';
        copyBtn.classList.toggle('hidden', !item.path);

        const counterEl = document.getElementById('lightboxCounter');
        const prevBtn = document.getElementById('lightboxPrevBtn');
        const nextBtn = document.getElementById('lightboxNextBtn');
        const hasMulti = items.length > 1;
        if (counterEl) {
          counterEl.textContent = `${idx + 1} / ${items.length}`;
          counterEl.classList.toggle('hidden', !hasMulti);
        }
        if (prevBtn) {
          prevBtn.classList.toggle('hidden', !hasMulti);
          prevBtn.disabled = idx <= 0;
        }
        if (nextBtn) {
          nextBtn.classList.toggle('hidden', !hasMulti);
          nextBtn.disabled = idx >= items.length - 1;
        }

        const body = document.getElementById('lightboxBody');
        const zoomBtn = document.getElementById('lightboxZoomToggleBtn');
        if (body) {
          body.classList.remove('zoom-actual');
          body.scrollTop = 0;
          body.scrollLeft = 0;
        }
        if (zoomBtn) zoomBtn.textContent = '1:1 原图';
        document.getElementById('lightboxImg').src = item.dataUrl;
      }

      function stepArtifactLightbox(delta) {
        const items = state.lightboxItems || [];
        if (items.length <= 1) return;
        const nextIdx = state.lightboxIndex + delta;
        if (nextIdx < 0 || nextIdx >= items.length) return;
        state.lightboxIndex = nextIdx;
        renderLightboxCurrent();
      }

      function openArtifactLightbox(label, pathText, dataUrl, clickedKey = '') {
        if (!dataUrl) return;
        const items = buildLightboxGalleryItems();
        let idx = clickedKey ? items.findIndex((x) => x.key === clickedKey) : -1;
        if (idx < 0) {
          state.lightboxItems = [{ key: clickedKey || 'single', label, path: pathText, category: '', dataUrl }];
          state.lightboxIndex = 0;
        } else {
          state.lightboxItems = items;
          state.lightboxIndex = idx;
        }
        renderLightboxCurrent();
        document.getElementById('artifactLightboxBackdrop').classList.remove('hidden');
      }

      function formatBytesShort(bytes) {
        const n = Number(bytes || 0);
        if (!n) return '';
        if (n < 1024) return `${n} B`;
        if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
        return `${(n / (1024 * 1024)).toFixed(1)} MB`;
      }

      function parseUnifiedDiffSummary(diffText) {
        const raw = String(diffText || '');
        if (!raw.trim()) return { files: [], totalAdd: 0, totalDel: 0 };
        const files = [];
        const lines = raw.split('\n');
        let current = null;

        const flush = () => {
          if (!current) return;
          current.patch = current.patchLines.join('\n').trimEnd();
          delete current.patchLines;
          files.push(current);
          current = null;
        };

        for (const line of lines) {
          if (line.startsWith('diff --git ')) {
            flush();
            const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
            const filePath = m ? m[2] : line.slice(11).trim();
            current = {
              path: filePath,
              status: 'M',
              additions: 0,
              deletions: 0,
              binary: false,
              patchLines: [],
            };
            continue;
          }
          if (!current) continue;
          if (line.startsWith('new file mode')) {
            current.status = 'A';
          } else if (line.startsWith('deleted file mode')) {
            current.status = 'D';
          } else if (line.startsWith('rename from ') || line.startsWith('rename to ')) {
            current.status = 'R';
          } else if (line.startsWith('Binary files ')) {
            current.binary = true;
            current.patchLines.push(line);
          } else if (
            line.startsWith('@@ ') ||
            line.startsWith('+') ||
            line.startsWith('-') ||
            line.startsWith(' ')
          ) {
            if (line.startsWith('+++ ') || line.startsWith('--- ')) continue;
            if (line.startsWith('+')) current.additions += 1;
            else if (line.startsWith('-')) current.deletions += 1;
            current.patchLines.push(line);
          }
        }
        flush();

        let totalAdd = 0;
        let totalDel = 0;
        for (const f of files) {
          totalAdd += f.additions;
          totalDel += f.deletions;
        }
        return { files, totalAdd, totalDel };
      }

      function renderColorizedPatchHtml(patchText) {
        const lines = String(patchText || '').split('\n').slice(0, 400);
        const body = lines
          .map((line) => {
            if (line.startsWith('@@ ')) return `<span class="diff-line-hunk">${esc(line)}</span>`;
            if (line.startsWith('+')) return `<span class="diff-line-add">${esc(line)}</span>`;
            if (line.startsWith('-')) return `<span class="diff-line-del">${esc(line)}</span>`;
            return `<span class="diff-line-ctx">${esc(line)}</span>`;
          })
          .join('');
        const clipped = String(patchText || '').split('\n').length > 400
          ? `<span class="diff-line-hunk">… 该文件差异较长，仅预览前 400 行，可点击右上角「展开完整 Patch」查看全部</span>`
          : '';
        return `${body}${clipped}`;
      }

      async function loadTaskDiff(taskId) {
        try {
          state.diffCache = await callUiAction('read_diff', { taskId });
          state.diffShowAllFiles = false;
          state.diffShowRawPatch = false;
          state.diffExpandedFiles = new Set();
          renderDetailModal(true);
        } catch (err) {
          state.diffCache = { diff: '', note: err.message };
          renderDetailModal(true);
        }
      }

      async function loadTaskSpec() {
        const t = state.activeTask;
        if (!t) return;
        const targetSpec = t.specPath || 'AGENTS.md';
        try {
          state.specCache = await callUiAction('read_spec', {
            workspacePath: t.workspacePath,
            specPath: targetSpec,
          });
          renderDetailModal(true);
        } catch (err) {
          state.specCache = { exists: false, specPath: targetSpec, content: err.message };
          renderDetailModal(true);
        }
      }

      function isEditingInsideDetailModal() {
        if (state.detailDirty) return true;
        const active = document.activeElement;
        const modal = document.getElementById('detailModal');
        if (!active || !modal || !modal.contains(active)) return false;
        const tag = active.tagName;
        return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      }

      function syncActiveTaskLiveDraft() {
        const t = state.activeTask;
        if (!t) return;
        const titleEl = document.getElementById('editTitle');
        if (titleEl) t.title = titleEl.value;
        const modEl = document.getElementById('editModuleInput');
        if (modEl) t.module = modEl.value.trim();
        const descEl = document.getElementById('editDesc');
        if (descEl) t.description = descEl.value;
        const promptEl = document.getElementById('editPrompt');
        if (promptEl) t.prompt = promptEl.value;
        const statusEl = document.getElementById('editStatus');
        if (statusEl) t.status = statusEl.value;
        const prioEl = document.getElementById('editPriority');
        if (prioEl) t.priority = prioEl.value;
        const trackEl = document.getElementById('editTrack');
        if (trackEl) t.track = trackEl.value;
        const modelEl = document.getElementById('editModelSelect');
        if (modelEl) t.modelSelectValue = modelEl.value;
        const effortEl = document.getElementById('editEffortSelect');
        if (effortEl) t.reasoningEffort = effortEl.value;
        const specEl = document.getElementById('editSpecPath');
        if (specEl) t.specPath = specEl.value;
        const isoEl = document.getElementById('editIsoSelect');
        if (isoEl && !isoEl.disabled) t.isolationMode = isoEl.value;
        const cronEl = document.getElementById('editCronSelect');
        if (cronEl && cronEl.value !== '__CUSTOM_CRON__') t.cronExpr = cronEl.value;
        const targetConvEl = document.getElementById('editTargetConvSelect') || document.getElementById('dispatchSessionSelect');
        if (targetConvEl) t.targetConversationId = targetConvEl.value || null;
        const branchEl = document.getElementById('editBranchName');
        if (branchEl) t.customBranchName = branchEl.value;
      }

      function updateDetailDirtyVisual() {
        const badge = document.getElementById('detailDirtyBadge');
        const saveBtn = document.getElementById('btnSaveDetail');
        if (badge) badge.classList.toggle('hidden', !state.detailDirty);
        if (saveBtn) {
          saveBtn.classList.toggle('btn-primary', state.detailDirty);
          saveBtn.classList.toggle('btn-md', state.detailDirty);
          saveBtn.classList.toggle('btn-ghost-link', !state.detailDirty);
          saveBtn.textContent = state.detailDirty ? '保存修改' : '保存';
        }
      }

      async function saveActiveDetailEdits(silentToast = false) {
        const t = state.activeTask;
        if (!t) return;
        syncActiveTaskLiveDraft();
        const pendingTag = document.getElementById('detailCustomTagInput')?.value.trim();
        if (pendingTag) {
          t.tags = addTagToList(t.tags || [], pendingTag);
        }

        const res = await callUiAction('update_task', {
          taskId: t.id,
          module: t.module !== undefined ? t.module : undefined,
          title: t.title,
          tags: t.tags || [],
          status: t.status,
          priority: t.priority,
          track: t.track,
          model: t.modelSelectValue || 'auto',
          reasoningEffort: t.reasoningEffort || 'auto',
          specPath: t.specPath || '',
          isolationMode: t.isolationMode,
          branchName: t.customBranchName !== undefined ? t.customBranchName : undefined,
          targetConversationId: t.targetConversationId ?? '',
          cronExpr: t.cronExpr ?? '',
          description: t.description,
          prompt: t.prompt,
          blockedBy: (t.dependencies || []).map((d) => d.id),
        });
        state.activeTask = res.task;
        state.detailDirty = false;
        state.specCache = null;
        renderDetailModal(true);
        await refreshSnapshot(true);
        if (!silentToast) showToast('修改已保存');
      }

      function renderAcceptance(t) {
        const a = t.acceptance;
        if (!a) return '';
        const requests = a.requests.filter(r => r.state !== 'closed');
        const automatic = t.status === 'review' && a.run ? a.automaticReasons || [] : [];
        if (!a.applicable && !requests.length && !automatic.length) return '';
        const issues = [...a.reasons, ...a.holds, ...automatic.map(r => '自动验收受阻 · ' + r)];
        const label = a.verdict === 'failed' ? '未通过' :
          issues.length || a.verdict !== 'passed' ? '待验证' : '检查通过';
        const resultRows = (a.run?.items || []).map(item =>
          `<div style="margin-top:8px">
             <b>${item.passed ? '✓' : '○'} ${esc(item.text)}</b>
             <div style="overflow-wrap:anywhere;color:var(--ag-text-secondary)">${esc(item.gateId || '')} ${esc(item.detail || '缺少逐项证据')}</div>
           </div>`).join('');
        const requestRows = requests.map(r =>
          `<div style="margin-top:10px;overflow-wrap:anywhere">
             <b>${esc(r.key)}</b> · ${r.state === 'ready' ? '等待重新提交验证结果' : r.type === 'decision' ? '需要你决定' : '等待协调'}
             ${r.answer ? '<div>已记录的决定 · '+esc(r.answer)+'</div>' : ''}
             ${r.state === 'open' && !['archived','done'].includes(t.status) ?
               `<button class="btn" data-ready-key="${esc(r.key)}">${r.type === 'decision' ? '记录决定' : '资源已就绪，待复验'}</button>` : ''}
           </div>`).join('');
        return `<div class="section-card">
          <div class="section-card-head">
            <div class="section-card-title">验收与协调
              <span class="tag ${label === '检查通过' ? 'tag-success' : 'tag-warn'}">${label}</span>
            </div>
          </div>
          <div class="section-card-body" style="line-height:1.65;overflow-wrap:anywhere">
            ${a.required.length ? '必需门禁 · ' + esc(a.required.join(' / ')) : ''}
            ${issues.map(reason => `<div style="color:var(--ag-warning-fg)">${esc(reason)}</div>`).join('')}
            ${requestRows}
            ${a.run ? `<div style="font-size:12px;color:var(--ag-text-tertiary);margin-top:8px">本轮报告 · ${esc(a.run.runId)}</div>` : ''}
            ${resultRows}
          </div>
        </div>`;
      }

      function renderDetailModal(preserveModalScroll = false) {
        const t = state.activeTask;
        if (!t) return;
        const modal = document.getElementById('detailModal');
        const prevMainScroll = preserveModalScroll
          ? modal.querySelector('.detail-main, .detail-single-body')?.scrollTop || 0
          : 0;
        const prevSideScroll = preserveModalScroll
          ? modal.querySelector('.detail-side')?.scrollTop || 0
          : 0;

        const proj = state.projects.find((p) => p.path === t.workspacePath);
        const sessions = proj?.recentSessions || [];
        const currentDepIds = (t.dependencies || []).map((d) => d.id);
        const candidateDeps = state.tasks.filter(
          (x) =>
            x.workspacePath === t.workspacePath &&
            x.id !== t.id &&
            !currentDepIds.includes(x.id)
        );

        const doneChkCount = t.checklist.filter((x) => x.checked).length;
        const totalChkCount = t.checklist.length;
        const chkPercent = totalChkCount > 0 ? Math.round((doneChkCount / totalChkCount) * 100) : 0;

        /* Clean Header Execution Controls */
        let headerActionHtml = '';
        if (t.status === 'pending') {
          headerActionHtml = `
            <select id="dispatchSessionSelect" class="ag-select" style="height:33px;max-width:216px;font-size:12.6px;background-color:var(--tb-control-bg);" title="选择执行此任务的会话位置">
              ${buildDispatchTargetOptionsHtml(t.workspacePath, t.targetConversationId || '')}
            </select>
            <button type="button" class="btn btn-primary btn-md" id="btnDispatchTask">
              <svg viewBox="0 0 24 24" fill="currentColor" style="width:11.5px;height:11.5px;"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>
              <span>开始执行</span>
            </button>
          `;
        } else if (t.status === 'in_progress') {
          headerActionHtml = `
            <button type="button" class="btn btn-outline" id="btnResetStuckTask" title="原对话已关闭或卡住时，可将任务移回待处理">
              停止并移回待处理
            </button>
          `;
        } else if (t.status === 'done') {
          headerActionHtml = `
            <button type="button" class="btn btn-outline" id="btnRevertToReview" title="撤回完成状态，重新放回待确认">
              撤回完成
            </button>
          `;
        }

        const hasActiveWt = Boolean(
          t.worktreeMap &&
            (t.worktreeMap.mode === 'single' || t.worktreeMap.mode === 'mirror') &&
            Array.isArray(t.worktreeMap.repos) &&
            t.worktreeMap.repos.length > 0
        );

        const awaitingPlan = isTaskAwaitingPlan(t);

        /* Focused Workflow Actions in Footer */
        let footerWorkflowHtml = '';
        if (awaitingPlan) {
          footerWorkflowHtml = `
            <button type="button" class="btn btn-outline btn-md" id="btnAskPlanRevise">退回改方案</button>
            <button type="button" class="btn btn-outline btn-md" id="btnApproveOnly">仅通过方案</button>
            <button type="button" class="btn btn-primary btn-md" id="btnApproveAndRun">通过并开始执行</button>
          `;
        } else if (t.status === 'review') {
          footerWorkflowHtml = `
            <button type="button" class="btn btn-outline" id="btnRunCodeReview" title="新开只读会话检查本次代码改动">AI 复审</button>
            <button type="button" class="btn btn-outline btn-md" id="btnRejectCode">退回修改</button>
            ${hasActiveWt ? '<button type="button" class="btn btn-outline btn-md" id="btnCompleteNoMerge" title="不合并分支，直接标为已完成">仅标为完成</button>' : ''}
            <button type="button" class="btn btn-primary btn-md" id="btnCompleteMerge">${hasActiveWt ? '合并并完成' : '确认完成'}</button>
          `;
        }

        let contentHtml = '';
        if (state.detailTab === 'overview') {
          const allSpecs = [...new Set([...(t.availableSpecs || []), ...(t.specPath ? [t.specPath] : [])])];
          const hasWtCreated = Boolean(t.worktreeMap);
          const wtDir = t.worktreeMap?.rootWorktreeDir || '';
          const effortDisabled = getEffortsForModel(t.modelSelectValue || 'auto').length <= 1;
          const hasPromptText = Boolean(t.prompt && t.prompt.trim());
          const hasExtraProps = Boolean(
            (t.dependencies && t.dependencies.length > 0) ||
              t.cronExpr ||
              (t.specPath && t.specPath.toLowerCase() !== 'agents.md')
          );

          const checklistHtml =
            t.checklist.length === 0
              ? `<div style="padding:14px 18px;font-size:13px;color:var(--ag-text-tertiary);border-bottom:1px solid var(--ag-border-secondary);">暂无检查项，可在下方按需添加</div>`
              : t.checklist
                  .map(
                    (c) => `
                  <div class="chk-builder-row">
                    <label style="display:flex;align-items:flex-start;gap:11px;flex:1;cursor:pointer;">
                      <input type="checkbox" data-chk-item="${esc(c.id)}" ${c.checked ? 'checked' : ''} />
                      <div style="flex:1;">
                        <div style="${c.checked ? 'text-decoration:line-through;color:var(--ag-text-tertiary);' : ''}">${esc(c.text)}</div>
                        ${c.evidence ? `<div style="font-size:12px;color:var(--ag-text-secondary);margin-top:3px;">已验证：${esc(c.evidence)}</div>` : ''}
                      </div>
                    </label>
                    <button type="button" class="btn chk-del-btn" data-del-chk-item="${esc(c.id)}" title="移除">✕</button>
                  </div>
                `
                  )
                  .join('');

          const promptSectionHtml =
            !hasPromptText && !state.detailPromptEditing
              ? `<button type="button" class="prompt-collapse-trigger" id="btnExpandPromptEdit">
                   <span>+ 补充执行要求（可选，如指定测试命令或改动边界）</span>
                 </button>`
              : `<div class="section-card section-card-prompt">
                   <div class="section-card-head">
                     <div class="section-card-title">
                       <span>补充执行要求</span>
                     </div>
                     <div class="editor-tabs">
                       <button type="button" class="editor-tab ${!state.detailPromptEditing ? 'active' : ''}" data-detail-prompt-mode="preview">预览</button>
                       <button type="button" class="editor-tab ${state.detailPromptEditing ? 'active' : ''}" data-detail-prompt-mode="edit">编辑</button>
                     </div>
                   </div>
                   ${
                     state.detailPromptEditing
                       ? `<div style="padding:14px 16px;">
                            <textarea id="editPrompt" class="ag-textarea" style="min-height:130px;" placeholder="如：改动后运行指定测试脚本，不要改动公共接口…">${esc(t.prompt)}</textarea>
                          </div>`
                       : `<div class="section-card-body md-view" data-dblclick-edit="prompt" title="双击可编辑">${renderMarkdownSafe(t.prompt)}</div>`
                   }
                 </div>`;

          contentHtml = `
            <div class="detail-split">
              <!-- Left Primary Content Canvas -->
              <div class="detail-main">
                ${t.externalKey ? `<div class="workflow-callout">外部工单：${esc(t.externalSourceId)} / ${esc(t.externalKey)}</div>` : ''}
                ${renderAcceptance(t)}
                ${
                  t.waitingHuman && !t.acceptance?.requests?.some(r => r.state === 'open')
                    ? `<div class="workflow-callout callout-warn">
                         <div style="font-weight:650;font-size:14px;color:var(--ag-warning-fg);">需要你协助</div>
                         <div style="font-size:13.5px;line-height:1.6;">${esc(t.waitingReason || '')}</div>
                       </div>`
                    : ''
                }

                <!-- Section 1: Task Description -->
                <div class="section-card">
                  <div class="section-card-head">
                    <div class="section-card-title">
                      <span>任务说明</span>
                    </div>
                    <div class="editor-tabs">
                      <button type="button" class="editor-tab ${state.detailDescPreview ? 'active' : ''}" data-detail-desc-mode="preview">预览</button>
                      <button type="button" class="editor-tab ${!state.detailDescPreview ? 'active' : ''}" data-detail-desc-mode="edit">编辑</button>
                    </div>
                  </div>
                  ${
                    state.detailDescPreview
                      ? `<div class="section-card-body md-view" style="min-height:160px;" data-dblclick-edit="desc" title="双击可编辑">${renderMarkdownSafe(t.description)}</div>`
                      : `<div style="padding:14px 16px;">
                           <textarea id="editDesc" class="ag-textarea" style="min-height:220px;" placeholder="写清楚要解决的问题、期望效果或涉及的文件路径（支持 Markdown）…">${esc(t.description)}</textarea>
                         </div>`
                  }
                </div>

                <!-- Section 2: Supplemental Execution Prompt -->
                ${promptSectionHtml}

                <!-- Section 3: Acceptance Criteria -->
                <div class="section-card">
                  <div class="section-card-head">
                    <div class="section-card-title">
                      <span>验收标准</span>
                    </div>
                    ${
                      totalChkCount > 0
                        ? `<div class="chk-progress-wrap">
                             <div class="chk-progress-track">
                               <div class="chk-progress-fill" style="width:${chkPercent}%;"></div>
                             </div>
                             <span>${doneChkCount} / ${totalChkCount}</span>
                           </div>`
                        : `<span style="font-size:12px;color:var(--ag-text-tertiary);">可选</span>`
                    }
                  </div>
                  <div class="chk-builder">
                    ${checklistHtml}
                    <div class="chk-builder-add">
                      <span style="color:var(--ag-text-tertiary);font-size:16px;">+</span>
                      <input id="detailNewChkInput" type="text" placeholder="输入一条完成标准，回车添加…" />
                      <button type="button" class="btn btn-xs btn-outline" id="detailAddChkBtn">添加</button>
                    </div>
                  </div>
                </div>
              </div>

              <!-- Right Compact Property Sidebar (Core Card + Collapsible Extra Settings) -->
              <aside class="detail-side">
                <div class="side-group-card">
                  <div class="side-grid-2">
                    <div class="side-field-stack">
                      <label>状态</label>
                      <select id="editStatus" class="ag-select">
                        ${COLUMNS.map(
                          (col) => `<option value="${col.key}" ${t.status === col.key ? 'selected' : ''}>${col.label}</option>`
                        ).join('')}
                      </select>
                    </div>
                    <div class="side-field-stack">
                      <label>优先级</label>
                      <select id="editPriority" class="ag-select">
                        <option value="urgent" ${t.priority === 'urgent' ? 'selected' : ''}>紧急</option>
                        <option value="normal" ${t.priority === 'normal' ? 'selected' : ''}>普通</option>
                        <option value="low" ${t.priority === 'low' ? 'selected' : ''}>低优</option>
                      </select>
                    </div>
                  </div>

                  <div class="prop-list" style="padding-top:6px;border-top:1px solid var(--ag-border-secondary);">
                    <div class="prop-row">
                      <span class="prop-row-label">执行方式</span>
                      <select id="editTrack" class="ag-select">
                        <option value="fast" ${t.track === 'fast' ? 'selected' : ''}>直接改代码</option>
                        <option value="slow" ${t.track === 'slow' ? 'selected' : ''}>先给方案</option>
                      </select>
                    </div>
                    <div class="prop-row">
                      <span class="prop-row-label">AI 模型</span>
                      <select id="editModelSelect" class="ag-select">
                        ${buildModelSelectOptionsHtml(t.modelSelectValue || 'auto')}
                      </select>
                    </div>
                    <div class="prop-row">
                      <span class="prop-row-label">思考深度</span>
                      <select id="editEffortSelect" class="ag-select" ${effortDisabled ? 'disabled' : ''}>
                        ${buildEffortSelectOptionsHtml(t.modelSelectValue || 'auto', t.reasoningEffort || 'auto')}
                      </select>
                    </div>
                    <div class="prop-row">
                      <span class="prop-row-label">所属模块</span>
                      <input
                        id="editModuleInput"
                        type="text"
                        list="detailModuleDatalist"
                        class="ag-input"
                        maxlength="24"
                        placeholder="留空自动识别"
                        value="${esc(t.module || '')}"
                      />
                      <datalist id="detailModuleDatalist">
                        ${getKnownModulesForWorkspace(t.workspacePath)
                          .map((m) => `<option value="${esc(m)}"></option>`)
                          .join('')}
                      </datalist>
                    </div>
                  </div>

                  <div class="side-field-stack" style="padding-top:6px;border-top:1px solid var(--ag-border-secondary);">
                    <div style="display:flex;align-items:center;justify-content:space-between;">
                      <label>标签</label>
                      <span style="font-size:11.5px;color:var(--ag-text-tertiary);">${(t.tags || []).length}/6</span>
                    </div>
                    ${renderTagPickerHtml(t.tags || [], 'detail')}
                  </div>
                </div>

                <!-- Low-Frequency Settings Folded Cleanly -->
                <details class="side-more-fold" ${hasExtraProps ? 'open' : ''}>
                  <summary>
                    <span>更多设置</span>
                    <span style="font-size:11.5px;font-weight:400;color:var(--ag-text-tertiary);">分支 · 规范 · 依赖</span>
                  </summary>
                  <div class="side-more-body">
                    <div class="prop-list">
                      <div class="prop-row">
                        <span class="prop-row-label">工作目录</span>
                        <select id="editIsoSelect" class="ag-select" ${hasWtCreated ? 'disabled title="已创建分支目录后不可更改"' : ''}>
                          <option value="worktree" ${t.isolationMode === 'worktree' ? 'selected' : ''}>独立分支</option>
                          <option value="direct" ${t.isolationMode === 'direct' ? 'selected' : ''}>当前目录</option>
                        </select>
                      </div>
                      <div class="prop-row">
                        <span class="prop-row-label">关联规范</span>
                        <select id="editSpecPath" class="ag-select">
                          <option value="" ${!t.specPath ? 'selected' : ''}>不绑定</option>
                          ${allSpecs
                            .map((sp) => `<option value="${esc(sp)}" ${t.specPath === sp ? 'selected' : ''}>${esc(sp)}</option>`)
                            .join('')}
                        </select>
                      </div>
                      <div class="prop-row">
                        <span class="prop-row-label">派发会话</span>
                        <select id="editTargetConvSelect" class="ag-select">
                          ${buildDispatchTargetOptionsHtml(t.workspacePath, t.targetConversationId || '')}
                        </select>
                      </div>
                      <div class="prop-row">
                        <span class="prop-row-label">定时执行</span>
                        <select id="editCronSelect" class="ag-select">
                          ${buildCronSelectOptionsHtml(t.cronExpr)}
                        </select>
                      </div>
                    </div>

                    <div style="display:flex;flex-direction:column;gap:7px;padding-top:8px;border-top:1px solid var(--ag-border-secondary);font-size:12.5px;">
                      ${
                        !hasWtCreated && t.isolationMode === 'worktree'
                          ? `<div class="side-field-stack">
                               <label>分支名称</label>
                               <input id="editBranchName" type="text" class="ag-input ag-input-full" style="height:32px;font-size:12.5px;background:var(--tb-control-bg);" value="${esc(t.customBranchName || '')}" placeholder="默认：${esc(t.branchName || '')}" />
                             </div>`
                          : `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                               <span style="color:var(--ag-text-tertiary);">分支</span>
                               <span class="mono-id copyable-chip" data-copy-text="${esc(t.branchName || '')}" data-copy-label="分支名" style="max-width:170px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="点击复制分支名">${esc(t.branchName || '—')}</span>
                             </div>`
                      }
                      ${
                        wtDir
                          ? `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                               <span style="color:var(--ag-text-tertiary);">目录</span>
                               <span class="mono-id copyable-chip" data-copy-text="${esc(wtDir)}" data-copy-label="分支目录路径" style="max-width:170px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="点击复制目录：${esc(wtDir)}">${esc(wtDir)}</span>
                             </div>`
                          : ''
                      }
                    </div>

                    <div style="display:flex;flex-direction:column;gap:7px;padding-top:8px;border-top:1px solid var(--ag-border-secondary);">
                      <span style="font-size:12.5px;font-weight:500;color:var(--ag-text-secondary);">前置任务 (${(t.dependencies || []).length})</span>
                      ${
                        (t.dependencies || []).length > 0
                          ? `<div class="dep-pills">
                               ${t.dependencies
                                 .map(
                                   (d) => `
                                 <span class="dep-pill">
                                   <span class="dep-pill-jump issue-key" data-jump-task="${esc(d.id)}" title="点击查看 ${esc(d.title)}">${esc(d.id)} · ${STATUS_LABELS[d.status] || d.status}</span>
                                   <span style="cursor:pointer;opacity:0.7;" data-detail-rm-dep="${esc(d.id)}" title="移除">✕</span>
                                 </span>`
                                 )
                                 .join('')}
                             </div>`
                          : ''
                      }
                      <select id="detailAddDepSelect" class="ag-select" style="max-width:none;width:100%;height:32px;font-size:12.5px;background-color:var(--tb-control-bg);">
                        <option value="">+ 选择需先完成的任务…</option>
                        ${candidateDeps
                          .map((d) => `<option value="${esc(d.id)}">${esc(d.id)} · ${esc(d.title)}</option>`)
                          .join('')}
                      </select>
                    </div>
                  </div>
                </details>
              </aside>
            </div>
          `;
        } else if (state.detailTab === 'plan') {
          contentHtml = `
            <div class="detail-single-body">
              <div class="section-card">
                <div class="section-card-head">
                  <div class="section-card-title">
                    <span>实施方案</span>
                  </div>
                </div>
                <div class="section-card-body md-view">
                  ${t.planMarkdown ? renderMarkdownSafe(t.planMarkdown) : '<span style="color:var(--ag-text-tertiary);">AI 尚未提交实施方案。若执行方式设为「先给方案」，开始执行后方案会显示在这里。</span>'}
                </div>
              </div>
            </div>
          `;
        } else if (state.detailTab === 'spec') {
          const specLoaded = state.specCache;
          contentHtml = `
            <div class="detail-single-body">
              <div class="section-card">
                <div class="section-card-head">
                  <div>
                    <div class="section-card-title">
                      <span>项目规范：${esc(t.specPath || 'AGENTS.md')}</span>
                    </div>
                  </div>
                  <div style="display:flex;gap:8px;">
                    ${
                      specLoaded?.exists
                        ? `<button type="button" class="btn btn-xs btn-outline" id="btnToggleSpecRaw">${state.specRawMode ? '预览排版' : '查看源码'}</button>`
                        : ''
                    }
                    ${
                      !t.hasAgentsMd
                        ? `<button type="button" class="btn btn-primary btn-xs" id="btnDrawerInitAgents">生成 AGENTS.md</button>`
                        : `<button type="button" class="btn btn-outline btn-xs" id="btnReloadSpec">刷新</button>`
                    }
                  </div>
                </div>
                <div class="section-card-body">
                  ${
                    specLoaded
                      ? specLoaded.exists
                        ? state.specRawMode
                          ? `<div class="pre-block">${esc(specLoaded.content)}</div>`
                          : `<div class="md-view">${renderMarkdownSafe(specLoaded.content)}</div>`
                        : `<div class="pre-block">当前项目尚未创建 ${esc(specLoaded.specPath)}，可点击右上角一键生成模板。</div>`
                      : `<div class="pre-block">正在读取项目规范…</div>`
                  }
                </div>
              </div>
            </div>
          `;
        } else if (state.detailTab === 'diff') {
          const latestExec = t.executions?.[0];
          const report = latestExec?.report;
          const execModelNote = latestExec?.modelLabel
            ? `运行模型：${esc(latestExec.modelLabel)}`
            : '';
          const artifactEntries = normalizeArtifactEntries(report?.artifacts);
          const imageArtifacts = artifactEntries.filter((a) => a.kind === 'image');
          const heatmapImages = imageArtifacts.filter((a) => a.category === 'heatmap');
          const deviceImages = imageArtifacts.filter((a) => a.category !== 'heatmap');
          const fileArtifacts = artifactEntries.filter((a) => a.kind !== 'image');

          const renderArtifactCardsHtml = (list) => `
            <div class="artifact-grid">
              ${list
                .map((art) => {
                  const prev = state.artifactPreviews[art.key];
                  const sizeLabel = formatBytesShort(prev?.byteSize || art.byteSize);
                  const thumbHtml = prev?.ok
                    ? `<img src="${prev.dataUrl}" alt="${esc(art.label)}" loading="lazy" />`
                    : prev && !prev.ok
                      ? `<div class="artifact-thumb-placeholder">${esc(prev.error || '截图不可用')}</div>`
                      : `<div class="artifact-thumb-placeholder">正在加载截图…</div>`;
                  return `
                    <div class="artifact-card" data-lightbox-key="${esc(art.key)}" data-lightbox-label="${esc(art.label)}" data-lightbox-path="${esc(art.resolvedPath || art.path)}">
                      <div class="artifact-thumb-wrap">${thumbHtml}</div>
                      <div class="artifact-caption">
                        <span class="artifact-caption-title" title="${esc(art.label)}">${esc(art.label)}</span>
                        <span class="artifact-caption-meta">${esc(sizeLabel)}</span>
                      </div>
                    </div>
                  `;
                })
                .join('')}
            </div>
          `;

          const projGroups = Array.isArray(t.projectConfig?.artifactGroups) ? t.projectConfig.artifactGroups : [];
          const heatmapGroupCfg = projGroups.find((g) => g.key === 'heatmap') || {
            key: 'heatmap',
            icon: '🔍',
            title: '视觉对比',
            emptyHint: '暂无对比图',
          };
          const deviceGroupCfg = projGroups.find((g) => g.key === 'device') || {
            key: 'device',
            icon: '🖼️',
            title: '界面截图',
            emptyHint: '暂无截图',
          };
          const artifactGroupDefs = [
            {
              key: 'heatmap',
              icon: heatmapGroupCfg.icon || '🔍',
              title: heatmapGroupCfg.title || '视觉对比',
              emptyHint: heatmapGroupCfg.emptyHint || '暂无对比图',
              items: heatmapImages,
            },
            {
              key: 'device',
              icon: deviceGroupCfg.icon || '🖼️',
              title: deviceGroupCfg.title || '界面截图',
              emptyHint: deviceGroupCfg.emptyHint || '暂无截图',
              items: deviceImages,
            },
          ];

          const nonEmptyGroupKeys = artifactGroupDefs.filter((g) => g.items.length > 0).map((g) => g.key);
          const allArtifactGroupsExpanded =
            nonEmptyGroupKeys.length > 0 && nonEmptyGroupKeys.every((k) => Boolean(state.artifactGroupExpanded?.[k]));

          const artifactsSectionHtml =
            artifactEntries.length > 0
              ? `<div class="section-card">
                   <div class="section-card-head">
                     <div class="section-card-title">
                       <span>验证截图与附件 (${artifactEntries.length})</span>
                     </div>
                     <div style="display:flex;align-items:center;gap:8px;">
                       ${
                         imageArtifacts.length > 0
                           ? `<button type="button" class="btn btn-xs btn-outline" data-artifact-expand-all="${allArtifactGroupsExpanded ? 'collapse' : 'expand'}">${allArtifactGroupsExpanded ? '全部收起' : '全部展开'}</button>`
                           : ''
                       }
                     </div>
                   </div>
                   <div class="section-card-body">
                     ${
                       imageArtifacts.length > 0
                         ? `<div class="artifact-groups">
                              ${artifactGroupDefs
                                .map((grp) => {
                                  const hasItems = grp.items.length > 0;
                                  const isOpen = hasItems && Boolean(state.artifactGroupExpanded?.[grp.key]);
                                  return `
                                    <div class="artifact-group ${isOpen ? 'is-open' : ''}">
                                      <button type="button" class="artifact-group-head" data-artifact-group-toggle="${grp.key}" ${hasItems ? '' : 'disabled'}>
                                        <span class="artifact-group-title-left">
                                          <span class="artifact-group-chevron">${hasItems ? '▸' : '·'}</span>
                                          <span>${grp.icon} ${grp.title}</span>
                                          <span class="artifact-group-count">${grp.items.length}</span>
                                        </span>
                                        <span class="artifact-group-hint">${hasItems ? (isOpen ? '收起' : '展开') : grp.emptyHint}</span>
                                      </button>
                                      ${isOpen ? `<div class="artifact-group-body">${renderArtifactCardsHtml(grp.items)}</div>` : ''}
                                    </div>
                                  `;
                                })
                                .join('')}
                            </div>`
                         : ''
                     }
                     ${
                       fileArtifacts.length > 0
                         ? `<div class="artifact-file-list">
                              ${fileArtifacts
                                .map(
                                  (art) => `
                                <div class="artifact-file-chip">
                                  <span>${art.kind === 'html_report' ? '📊' : '📄'}</span>
                                  <span style="font-weight:600;">${esc(art.label)}</span>
                                  <span class="mono-id" style="font-size:11.5px;color:var(--ag-text-tertiary);">${esc(art.path)}</span>
                                  <button type="button" class="btn btn-xs btn-outline" data-copy-text="${esc(art.resolvedPath || art.path)}" data-copy-label="文件路径">复制路径</button>
                                </div>
                              `
                                )
                                .join('')}
                            </div>`
                         : ''
                     }
                   </div>
                 </div>`
              : '';

          const qg = report?.qualityGates;
          const dr = report?.diffRisk;
          const cr = report?.codeReview;

          const qualityGatesHtml =
            qg?.ran && Array.isArray(qg.results) && qg.results.length > 0
              ? `<div class="section-card">
                   <div class="section-card-head">
                     <div class="section-card-title">
                       <span>自动检查</span>
                       <span class="tag ${qg.requiredPassed ? 'tag-success' : 'tag-danger'}">${qg.requiredPassed ? '通过' : '未通过'}</span>
                     </div>
                     <span style="font-size:12px;color:var(--ag-text-tertiary);">${qg.results.length} 项</span>
                   </div>
                   <div class="section-card-body" style="display:flex;flex-direction:column;gap:8px;">
                     ${qg.results
                       .map(
                         (r) => `
                       <div style="border:1px solid var(--ag-border-secondary);border-radius:8px;padding:9px 12px;background:var(--ag-bg-secondary);">
                         <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                           <div style="display:flex;align-items:center;gap:8px;">
                             <span class="tag ${r.passed ? 'tag-success' : 'tag-danger'}">${r.passed ? '✓ 通过' : `✕ 失败 (${r.exitCode})`}</span>
                             <strong style="font-size:13px;">${esc(r.name)}</strong>
                             <code class="mono-id" style="font-size:11.5px;color:var(--ag-text-tertiary);">${esc(r.command)}</code>
                           </div>
                           <span style="font-size:12px;color:var(--ag-text-tertiary);">${(Number(r.durationMs || 0) / 1000).toFixed(1)}s${r.required ? '' : ' · 可选'}</span>
                         </div>
                         ${!r.passed && r.output ? `<div class="pre-block" style="margin-top:8px;max-height:180px;overflow:auto;font-size:11.5px;">${esc(r.output)}</div>` : ''}
                       </div>`
                       )
                       .join('')}
                   </div>
                 </div>`
              : '';

          const diffRiskHtml =
            dr && (dr.reasons?.length > 0 || dr.findings?.length > 0)
              ? `<div class="section-card">
                   <div class="section-card-head">
                     <div class="section-card-title">
                       <span>变更风险提示</span>
                       <span class="tag ${dr.level === 'high' ? 'tag-danger' : dr.level === 'medium' ? 'tag-warn' : 'tag-success'}">${dr.level === 'high' ? '高风险' : dr.level === 'medium' ? '中风险' : '低风险'}</span>
                     </div>
                     <span class="mono-id" style="font-size:12px;color:var(--ag-text-secondary);">${dr.filesCount} 文件 · +${dr.additions} / -${dr.deletions}</span>
                   </div>
                   <div class="section-card-body" style="display:flex;flex-direction:column;gap:8px;font-size:13px;">
                     ${
                       dr.reasons?.length
                         ? `<div style="display:flex;flex-wrap:wrap;gap:6px;">${dr.reasons.map((rs) => `<span class="tag tag-warn">${esc(rs)}</span>`).join('')}</div>`
                         : ''
                     }
                     ${
                       dr.findings?.length
                         ? `<div style="display:flex;flex-direction:column;gap:6px;">
                              ${dr.findings
                                .map(
                                  (f) => `
                                <div style="padding:7px 10px;border-radius:6px;border:1px solid var(--ag-border-secondary);background:var(--ag-bg-secondary);display:flex;flex-direction:column;gap:3px;">
                                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                                    <span class="tag ${f.severity === 'major' ? 'tag-danger' : 'tag-warn'}">${esc(f.label)}</span>
                                    <span class="mono-id" style="font-size:11.5px;color:var(--ag-text-secondary);">${esc(f.file)}</span>
                                  </div>
                                  <code style="font-size:11.5px;color:var(--ag-text-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(f.snippet)}</code>
                                </div>`
                                )
                                .join('')}
                            </div>`
                         : ''
                     }
                   </div>
                 </div>`
              : '';

          const codeReviewHtml =
            cr || t.status === 'review'
              ? `<div class="section-card">
                   <div class="section-card-head">
                     <div class="section-card-title">
                       <span>AI 代码复审</span>
                       ${
                         cr
                           ? `<span class="tag ${cr.verdict === 'approve' ? 'tag-success' : cr.verdict === 'request_changes' ? 'tag-danger' : 'tag-info'}">${cr.verdict === 'approve' ? '通过' : cr.verdict === 'request_changes' ? '建议修改' : '有补充意见'}</span>`
                           : '<span class="tag">未执行</span>'
                       }
                     </div>
                     <button type="button" class="btn btn-xs btn-outline" id="btnRunCodeReviewInline">${cr ? '重新复审' : 'AI 复审'}</button>
                   </div>
                   <div class="section-card-body" style="display:flex;flex-direction:column;gap:10px;font-size:13px;">
                     ${
                       cr
                         ? `<div class="md-view">${renderMarkdownSafe(cr.summary)}</div>
                            ${
                              Array.isArray(cr.issues) && cr.issues.length > 0
                                ? `<div style="display:flex;flex-direction:column;gap:6px;">
                                     ${cr.issues
                                       .map(
                                         (iss) => `
                                       <div style="padding:8px 11px;border-radius:7px;border:1px solid var(--ag-border-secondary);background:var(--ag-bg-secondary);display:flex;flex-direction:column;gap:4px;">
                                         <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                                           <span class="tag ${iss.severity === 'blocker' ? 'tag-danger' : iss.severity === 'major' ? 'tag-warn' : 'tag-info'}">${esc(iss.severity || 'major')}</span>
                                           ${iss.file ? `<span class="mono-id" style="font-size:11.5px;color:var(--ag-text-secondary);">${esc(iss.file)}${iss.line ? `:${iss.line}` : ''}</span>` : ''}
                                         </div>
                                         <div style="color:var(--ag-text-primary);">${esc(iss.message)}</div>
                                         ${iss.suggestion ? `<div style="font-size:12px;color:var(--ag-text-secondary);">建议：${esc(iss.suggestion)}</div>` : ''}
                                       </div>`
                                       )
                                       .join('')}
                                   </div>`
                                : '<div style="font-size:12.5px;color:var(--ag-text-secondary);">未发现阻断问题。</div>'
                            }`
                         : '<div style="color:var(--ag-text-tertiary);">可按需新开独立只读会话，检查本次代码改动是否有遗漏或隐患。</div>'
                     }
                   </div>
                 </div>`
              : '';

          const hasMeaningfulRisk = Boolean(report?.risks && !/^(无|暂无|none|n\/a|-)$/i.test(String(report.risks).trim()));

          contentHtml = `
            <div class="detail-single-body">
              ${
                report
                  ? `<div class="section-card">
                       <div class="section-card-head">
                         <div class="section-card-title">
                           <span>执行总结</span>
                         </div>
                         <span style="font-size:12px;color:var(--ag-text-tertiary);">${execModelNote}</span>
                       </div>
                       <div class="section-card-body" style="display:flex;flex-direction:column;gap:14px;">
                         ${
                           Array.isArray(report.howToVerify) && report.howToVerify.length > 0
                             ? `<div style="padding:10px 14px;border-radius:8px;background:var(--ag-bg-secondary);border:1px solid var(--ag-border-primary);">
                                  <div style="font-weight:600;font-size:13px;color:var(--ag-text-primary);margin-bottom:5px;">怎么验收</div>
                                  <ol style="margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px;font-size:13px;color:var(--ag-text-secondary);">
                                    ${report.howToVerify.map((step) => `<li>${esc(step)}</li>`).join('')}
                                  </ol>
                                </div>`
                             : ''
                         }
                         <div>
                           <div style="font-weight:600;font-size:13px;color:var(--ag-text-secondary);margin-bottom:6px;">做了什么</div>
                           <div class="md-view">${renderMarkdownSafe(report.summary)}</div>
                         </div>
                         ${
                           report.verification
                             ? `<div>
                                  <div style="font-weight:600;font-size:13px;color:var(--ag-text-secondary);margin-bottom:6px;">自测结果</div>
                                  <div class="md-view">${renderMarkdownSafe(report.verification)}</div>
                                </div>`
                             : ''
                         }
                         ${
                           report.lessonsLearned
                             ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-top:8px;border-top:1px solid var(--ag-border-secondary);font-size:13px;color:var(--ag-text-secondary);">
                                  <span><strong>经验记录：</strong>${esc(report.lessonsLearned)}</span>
                                  <button type="button" class="btn btn-xs btn-outline" id="btnAppendReportLesson">写入 AGENTS.md</button>
                                </div>`
                             : ''
                         }
                         ${hasMeaningfulRisk ? `<div style="font-size:13px;color:var(--ag-warning-fg);"><strong>注意：</strong>${esc(report.risks)}</div>` : ''}
                       </div>
                     </div>`
                  : ''
              }
              ${artifactsSectionHtml}
              ${qualityGatesHtml}
              ${diffRiskHtml}
              ${codeReviewHtml}
              ${(() => {
                const dc = state.diffCache;
                const parsedDiff = dc?.diff ? parseUnifiedDiffSummary(dc.diff) : { files: [], totalAdd: 0, totalDel: 0 };
                const files = parsedDiff.files;
                const visibleFiles = state.diffShowAllFiles ? files : files.slice(0, 12);
                const hiddenFileCount = Math.max(0, files.length - visibleFiles.length);
                const hasRawDiff = Boolean(dc?.diff);
                const sourceBadge =
                  dc?.source === 'archived_snapshot' || dc?.archived
                    ? `<span class="tag" style="margin-left:4px;">归档快照</span>`
                    : dc?.source === 'live_worktree' || dc?.source === 'live_branch'
                      ? `<span class="tag" style="margin-left:4px;">当前分支</span>`
                      : dc?.source === 'commit_grep' || dc?.source === 'recorded_commits'
                        ? `<span class="tag" style="margin-left:4px;">历史提交</span>`
                        : '';

                const filesHtml =
                  files.length > 0
                    ? `<div class="diff-summary-bar">
                         <div class="diff-summary-counts">
                           <span>共 <strong>${files.length}</strong> 个文件</span>
                           <span class="diff-stat-add">+${parsedDiff.totalAdd}</span>
                           <span class="diff-stat-del">-${parsedDiff.totalDel}</span>
                         </div>
                         <span style="font-size:11.5px;color:var(--ag-text-tertiary);">点击文件名展开改动详情</span>
                       </div>
                       <div class="diff-file-list">
                         ${visibleFiles
                           .map((f) => {
                             const slashIdx = f.path.lastIndexOf('/');
                             const dirPart = slashIdx >= 0 ? f.path.slice(0, slashIdx + 1) : '';
                             const basePart = slashIdx >= 0 ? f.path.slice(slashIdx + 1) : f.path;
                             const isOpen = state.diffExpandedFiles?.has(f.path);
                             return `
                               <div class="diff-file-item">
                                 <button type="button" class="diff-file-row" data-diff-file-toggle="${esc(f.path)}">
                                   <span class="diff-file-row-left">
                                     <span class="diff-file-status diff-status-${esc(f.status)}">${esc(f.status)}</span>
                                     <span class="diff-file-path" title="${esc(f.path)}"><span class="diff-file-dir">${esc(dirPart)}</span><span class="diff-file-base">${esc(basePart)}</span></span>
                                   </span>
                                   <span class="diff-file-row-right">
                                     ${f.binary ? `<span style="color:var(--ag-text-tertiary);">二进制文件</span>` : `${f.additions > 0 ? `<span class="diff-stat-add">+${f.additions}</span>` : ''}${f.deletions > 0 ? `<span class="diff-stat-del">-${f.deletions}</span>` : ''}`}
                                     <span style="color:var(--ag-text-tertiary);">${isOpen ? '▾' : '▸'}</span>
                                   </span>
                                 </button>
                                 ${isOpen ? `<div class="diff-file-patch">${f.patch ? renderColorizedPatchHtml(f.patch) : '<span class="diff-line-ctx">（无文本差异）</span>'}</div>` : ''}
                               </div>
                             `;
                           })
                           .join('')}
                       </div>
                       ${
                         hiddenFileCount > 0
                           ? `<div style="display:flex;justify-content:center;">
                                <button type="button" class="btn btn-xs btn-outline" id="btnDiffShowAllFiles">展开其余 ${hiddenFileCount} 个文件</button>
                              </div>`
                           : ''
                       }`
                    : dc
                      ? `<div class="pre-block">${esc(dc.diffStat || dc.note || '暂无代码改动。')}</div>`
                      : `<div class="pre-block">正在读取代码改动…</div>`;

                return `
              <div class="section-card">
                <div class="section-card-head">
                  <div class="section-card-title">
                    <span>代码改动</span>
                    ${sourceBadge}
                    ${dc?.truncated ? `<span class="tag tag-warn">仅显示前 128KB</span>` : ''}
                  </div>
                  <div style="display:flex;align-items:center;gap:6px;">
                    ${hasRawDiff ? `<button type="button" class="btn btn-xs btn-outline" id="btnToggleRawPatch">${state.diffShowRawPatch ? '收起 Patch' : '完整 Patch'}</button>` : ''}
                    <button type="button" class="btn btn-xs btn-outline" id="btnReloadDiff">刷新</button>
                  </div>
                </div>
                <div class="section-card-body" style="display:flex;flex-direction:column;gap:10px;">
                  ${
                    dc?.commits && dc.commits.length > 0
                      ? `<div style="display:flex;flex-direction:column;gap:4px;padding:8px 11px;border-radius:8px;background:var(--ag-bg-secondary);border:1px solid var(--ag-border-secondary);">
                           <div style="font-size:11.5px;font-weight:600;color:var(--ag-text-tertiary);">提交记录 (${dc.commits.length})</div>
                           ${dc.commits
                             .map(
                               (c) => `
                             <div style="display:flex;align-items:baseline;gap:8px;font-size:12.5px;min-width:0;">
                               <span class="mono-id" style="color:var(--ag-text-secondary);flex-shrink:0;">${esc(String(c.sha || '').slice(0, 8))}</span>
                               <span style="color:var(--ag-text-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(c.subject || '')}">${esc(c.subject || '(无提交说明)')}</span>
                             </div>
                           `
                             )
                             .join('')}
                         </div>`
                      : ''
                  }
                  ${filesHtml}
                  ${
                    state.diffShowRawPatch && hasRawDiff
                      ? `<div class="pre-block" style="max-height:480px;">${esc(dc.diff)}</div>`
                      : ''
                  }
                </div>
              </div>`;
              })()}
              ${
                (t.executions || []).length > 0
                  ? `<details class="maint-fold">
                       <summary>
                         <span>执行历史 (${t.executions.length})</span>
                         <span style="font-size:12px;font-weight:400;">展开 ▾</span>
                       </summary>
                       <div class="maint-fold-body">
                         ${t.executions
                           .map(
                             (ex) => `
                           <div class="setting-row" style="padding:10px 16px;font-size:13px;">
                             <div style="display:flex;align-items:center;gap:10px;">
                               <span class="mono-id">${esc(ex.id)}</span>
                               <span>${esc(ex.agentRole || '执行')}</span>
                               ${ex.modelLabel ? `<span class="tag">${esc(ex.modelLabel)}</span>` : ''}
                             </div>
                             <div style="display:flex;align-items:center;gap:12px;color:var(--ag-text-tertiary);font-size:12px;">
                               <span>${ex.state === 'succeeded' ? '已完成' : ex.state === 'running' ? '进行中' : '已中止'}</span>
                               <span>${fmtTime(ex.startedAt)}</span>
                             </div>
                           </div>`
                           )
                           .join('')}
                       </div>
                     </details>`
                  : ''
              }
            </div>
          `;
        } else if (state.detailTab === 'comments') {
          contentHtml = `
            <div class="detail-single-body">
              <div style="display:flex;flex-direction:column;gap:10px;">
                ${
                  t.comments.length === 0
                    ? `<div style="font-size:13.5px;color:var(--ag-text-tertiary);">暂无讨论记录</div>`
                    : t.comments
                        .map(
                          (c) => `
                        <div class="section-card" style="padding:13px 16px;">
                          <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--ag-text-tertiary);margin-bottom:5px;">
                            <strong style="color:var(--ag-text-secondary);">${c.author === 'user' ? '我' : c.author === 'agent' ? 'AI' : '系统'}</strong>
                            <span>${fmtTime(c.created_at)}</span>
                          </div>
                          <div style="font-size:13.8px;line-height:1.65;white-space:pre-wrap;">${esc(c.body)}</div>
                        </div>
                      `
                        )
                        .join('')
                }
              </div>
              <div class="section-card" style="margin-top:4px;">
                <div class="section-card-head">
                  <div class="section-card-title">补充要求或反馈</div>
                </div>
                <div class="section-card-body" style="display:flex;flex-direction:column;gap:12px;">
                  <textarea id="newCommentInput" class="ag-textarea" placeholder="写下补充信息或修改意见…"></textarea>
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
                    <label style="display:inline-flex;align-items:center;gap:7px;font-size:12.8px;color:var(--ag-text-secondary);cursor:pointer;">
                      <input type="checkbox" id="chkSyncDescOnComment" style="width:15px;height:15px;" checked />
                      <span>同时追加到任务说明</span>
                    </label>
                    <div style="display:flex;gap:8px;">
                      <button type="button" class="btn btn-outline btn-md" id="btnAddCommentOnly">仅留言</button>
                      <button type="button" class="btn btn-primary btn-md" id="btnAddCommentWake">发送并继续执行</button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          `;
        }

        const alertBadgeHtml = t.waitingHuman
          ? `<span class="calm-alert-pill calm-alert-warn">需协助</span>`
          : t.priority === 'urgent' && t.status !== 'done'
            ? `<span class="calm-alert-pill calm-alert-danger">紧急</span>`
            : '';

        modal.innerHTML = `
          <!-- Zone 1: Clean, Uncluttered Header -->
          <div class="detail-hero-header">
            <div class="detail-hero-top">
              <div class="detail-hero-badges">
                <span class="hero-issue-key" data-copy-text="${esc(t.id)}" data-copy-label="任务编号" title="点击复制编号">${esc(t.id)}</span>
                <span class="proj-pill" style="font-size:12px;">${esc(t.projectName)}</span>
                ${renderStatusPillHtml(t.status, awaitingPlan)}
                ${t.status === 'done' ? renderCompletedSourceBadgeHtml(t) : ''}
                ${alertBadgeHtml}
              </div>
              <div class="detail-hero-actions">
                ${headerActionHtml}
                <button type="button" class="btn btn-icon" id="closeDetailModalBtn" title="关闭 (Esc)" style="margin-left:2px;">✕</button>
              </div>
            </div>
            <input
              id="editTitle"
              type="text"
              class="hero-title-input"
              value="${esc(t.title)}"
              placeholder="输入任务标题…"
            />
          </div>

          <!-- Navigation Tabs (Clear Everyday Labels) -->
          <div class="modal-tabs">
            <button type="button" data-dtab="overview" class="${state.detailTab === 'overview' ? 'active' : ''}">
              <span>任务内容</span>
              ${totalChkCount > 0 ? `<span class="tab-badge">${doneChkCount}/${totalChkCount}</span>` : ''}
            </button>
            <button type="button" data-dtab="plan" class="${state.detailTab === 'plan' ? 'active' : ''}">实施方案</button>
            <button type="button" data-dtab="diff" class="${state.detailTab === 'diff' ? 'active' : ''}">改动与验收</button>
            <button type="button" data-dtab="comments" class="${state.detailTab === 'comments' ? 'active' : ''}">
              <span>讨论</span>
              ${t.comments.length > 0 ? `<span class="tab-badge">${t.comments.length}</span>` : ''}
            </button>
            <button type="button" data-dtab="spec" class="${state.detailTab === 'spec' ? 'active' : ''}">项目规范</button>
          </div>

          <!-- Zone 2 & 3: Main Body -->
          ${contentHtml}

          <!-- Zone 4: Focused Footer -->
          <div class="detail-footer">
            <div style="display:flex;align-items:center;gap:6px;">
              <button type="button" class="btn-ghost-link" id="btnArchiveSingle" title="归档后不再显示在看板">归档</button>
              <button type="button" class="btn-ghost-danger" id="btnDeleteSingle" title="永久删除此任务">删除</button>
              <span style="font-size:12px;color:var(--ag-text-tertiary);margin-left:6px;">更新于 ${fmtTime(t.updatedAt)}</span>
            </div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end;">
              <span id="detailDirtyBadge" class="dirty-indicator ${state.detailDirty ? '' : 'hidden'}">未保存</span>
              <button type="button" class="btn ${state.detailDirty ? 'btn-primary btn-md' : 'btn-ghost-link'}" id="btnSaveDetail" title="保存修改 (⌘S)">${state.detailDirty ? '保存修改' : '保存'}</button>
              ${footerWorkflowHtml || '<button type="button" class="btn btn-outline btn-md" id="btnFooterCloseDetail">关闭</button>'}
            </div>
          </div>
        `;

        if (preserveModalScroll) {
          const scrollTarget = modal.querySelector('.detail-main, .detail-single-body');
          if (scrollTarget) scrollTarget.scrollTop = prevMainScroll;
          const sideTarget = modal.querySelector('.detail-side');
          if (sideTarget) sideTarget.scrollTop = prevSideScroll;
        }
        TaskboardMarkdown.runPostRender(modal);
      }

      /* =====================================================================
         Template Designer Modal (with Model + Reasoning Effort)
         ===================================================================== */
      function openTemplateEditor(sourceTpl = null, isClone = false) {
        state.tplDraft = sourceTpl
          ? {
              id: isClone ? '' : sourceTpl.id,
              name: isClone ? `${sourceTpl.name}（副本）` : sourceTpl.name,
              summary: sourceTpl.summary || '',
              category: sourceTpl.category || '自定义',
              titlePrefix: sourceTpl.titlePrefix || '',
              track: sourceTpl.track || 'fast',
              modelSelect: sourceTpl.modelSelectValue || 'auto',
              reasoningEffort: sourceTpl.reasoningEffort || 'auto',
              priority: sourceTpl.priority || 'normal',
              isolationMode: sourceTpl.isolationMode || 'worktree',
              description: sourceTpl.description || '',
              prompt: sourceTpl.prompt || '',
              checklist: [...(sourceTpl.checklist || [])],
              tags: [...(sourceTpl.tags || [])],
              builtin: isClone ? false : Boolean(sourceTpl.builtin),
              customized: isClone ? false : Boolean(sourceTpl.customized),
            }
          : {
              id: '',
              name: '',
              summary: '',
              category: '自定义',
              titlePrefix: '',
              track: 'fast',
              modelSelect: 'auto',
              reasoningEffort: 'auto',
              priority: 'normal',
              isolationMode: 'worktree',
              description: '## 目标说明\n- \n\n## 注意事项\n- ',
              prompt: '',
              checklist: [],
              tags: [],
              builtin: false,
              customized: false,
            };

        document.getElementById('tplEditorBackdrop').classList.remove('hidden');
        renderTemplateEditorModal();
      }

      function syncTplDraftInputs() {
        const d = state.tplDraft;
        if (!d) return;
        const getVal = (id) => document.getElementById(id)?.value;
        if (getVal('tplEditName') !== undefined) d.name = getVal('tplEditName');
        if (getVal('tplEditSummary') !== undefined) d.summary = getVal('tplEditSummary');
        if (getVal('tplEditCategory') !== undefined) d.category = getVal('tplEditCategory');
        if (getVal('tplEditPrefix') !== undefined) d.titlePrefix = getVal('tplEditPrefix');
        if (getVal('tplEditTrack') !== undefined) d.track = getVal('tplEditTrack');
        if (getVal('tplEditModel') !== undefined) d.modelSelect = getVal('tplEditModel');
        if (getVal('tplEditEffort') !== undefined) d.reasoningEffort = getVal('tplEditEffort');
        if (getVal('tplEditIso') !== undefined) d.isolationMode = getVal('tplEditIso');
        if (getVal('tplEditPrio') !== undefined) d.priority = getVal('tplEditPrio');
        if (getVal('tplEditDesc') !== undefined) d.description = getVal('tplEditDesc');
        if (getVal('tplEditPrompt') !== undefined) d.prompt = getVal('tplEditPrompt');
      }

      function renderTemplateEditorModal() {
        const d = state.tplDraft;
        if (!d) return;
        const modal = document.getElementById('tplEditorModal');
        modal.innerHTML = `
          <div class="composer-header">
            <span style="font-weight:650;font-size:15.5px;">${d.builtin ? '编辑默认模板' : d.id ? '编辑任务模板' : '新建自定义模板'}</span>
            <button type="button" class="btn btn-icon" id="closeTplEditorBtn">✕</button>
          </div>
          <div class="composer-body">
            <div class="field-row">
              <div class="field">
                <label>模板名称（建议精简在 6 字以内）</label>
                <input id="tplEditName" type="text" class="ag-input ag-input-full" value="${esc(d.name)}" placeholder="例如：多语言适配" />
              </div>
              <div class="field">
                <label>分类标签与可选标题前缀</label>
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
                  <input id="tplEditCategory" type="text" class="ag-input ag-input-full" value="${esc(d.category)}" placeholder="分类（如：客户端）" />
                  <input id="tplEditPrefix" type="text" class="ag-input ag-input-full" value="${esc(d.titlePrefix)}" placeholder="可选前缀（可留空）" />
                </div>
              </div>
            </div>

            <div class="field">
              <label>适用场景简介</label>
              <input id="tplEditSummary" type="text" class="ag-input ag-input-full" value="${esc(d.summary)}" placeholder="一句话说明该模板适用的开发或排查场景…" />
            </div>

            <div class="field-row">
              <div class="field">
                <label>预设模型与思考强度</label>
                <div style="display:grid;grid-template-columns:1.1fr 0.9fr;gap:8px;">
                  <select id="tplEditModel" class="ag-select" style="max-width:none;width:100%;height:36px;">
                    ${buildModelSelectOptionsHtml(d.modelSelect)}
                  </select>
                  <select id="tplEditEffort" class="ag-select" style="max-width:none;width:100%;height:36px;">
                    ${buildEffortSelectOptionsHtml(d.modelSelect, d.reasoningEffort)}
                  </select>
                </div>
              </div>
              <div class="field">
                <label>执行方式、目录与优先级</label>
                <div style="display:grid;grid-template-columns:1fr 1fr 0.7fr;gap:8px;">
                  <select id="tplEditTrack" class="ag-select" style="max-width:none;width:100%;height:36px;">
                    <option value="fast" ${d.track === 'fast' ? 'selected' : ''}>直接执行</option>
                    <option value="slow" ${d.track === 'slow' ? 'selected' : ''}>先确认方案</option>
                  </select>
                  <select id="tplEditIso" class="ag-select" style="max-width:none;width:100%;height:36px;">
                    <option value="worktree" ${d.isolationMode === 'worktree' ? 'selected' : ''}>独立分支</option>
                    <option value="direct" ${d.isolationMode === 'direct' ? 'selected' : ''}>原目录</option>
                  </select>
                  <select id="tplEditPrio" class="ag-select" style="max-width:none;width:100%;height:36px;">
                    <option value="normal" ${d.priority === 'normal' ? 'selected' : ''}>普通</option>
                    <option value="urgent" ${d.priority === 'urgent' ? 'selected' : ''}>紧急</option>
                    <option value="low" ${d.priority === 'low' ? 'selected' : ''}>低优</option>
                  </select>
                </div>
              </div>
            </div>

            <div class="field">
              <label>预设需求描述提纲 (Markdown)</label>
              <textarea id="tplEditDesc" class="ag-textarea" style="min-height:120px;">${esc(d.description)}</textarea>
            </div>

            <div class="field">
              <label>预设执行提示词 (Prompt)</label>
              <textarea id="tplEditPrompt" class="ag-textarea" style="min-height:76px;" placeholder="指导助手如何结合规范分析、编码与验证…">${esc(d.prompt)}</textarea>
            </div>

            <div class="field">
              <label>预设验收清单 (${d.checklist.length})</label>
              <div class="chk-builder">
                ${d.checklist
                  .map(
                    (item, idx) => `
                  <div class="chk-builder-row">
                    <span>${idx + 1}. ${esc(item)}</span>
                    <button type="button" class="btn chk-del-btn" data-tpl-rm-chk="${idx}">✕</button>
                  </div>
                `
                  )
                  .join('')}
                <div class="chk-builder-add">
                  <span style="color:var(--ag-text-tertiary);">+</span>
                  <input id="tplNewChkInput" type="text" placeholder="输入检查项并按 Enter 添加…" />
                  <button type="button" class="btn btn-xs btn-outline" id="tplAddChkBtn">添加</button>
                </div>
              </div>
            </div>
          </div>
          <div class="modal-footer">
            <div>
              ${
                d.builtin && d.customized
                  ? `<button type="button" class="btn btn-outline btn-md" id="resetTplEditorBtn">恢复默认</button>`
                  : ''
              }
            </div>
            <div style="display:flex;gap:10px;">
              <button type="button" class="btn btn-outline btn-md" id="cancelTplEditorBtn">取消</button>
              <button type="button" class="btn btn-primary btn-md" id="saveTplEditorBtn">保存模板</button>
            </div>
          </div>
        `;
      }

