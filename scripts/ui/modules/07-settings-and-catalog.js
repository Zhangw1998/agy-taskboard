      /* =====================================================================
         Settings View (Calm, Concise 4-Tab Layout — Minimal Reading Load)
         & Standalone Template / Tag Studio Modal
         ===================================================================== */

      function resolveSettingsTargetWorkspace() {
        if (
          state.projectConfigWorkspace &&
          state.projects.some((p) => p.path === state.projectConfigWorkspace)
        ) {
          return state.projectConfigWorkspace;
        }
        if (state.selectedProject && state.selectedProject !== '__ALL__') {
          state.projectConfigWorkspace = state.selectedProject;
          return state.selectedProject;
        }
        if (state.projects.length > 0) {
          state.projectConfigWorkspace = state.projects[0].path;
          return state.projects[0].path;
        }
        return '';
      }

      function initProjectConfigDraftFromInfo(info) {
        const cfg = info?.config || {};
        state.projectConfigDraft = {
          workspacePath: info?.workspacePath || '',
          revision: info?.revision,
          strict: !!cfg.acceptance,
          requiredGates: (cfg.acceptance?.requiredGates || []).join(', '),
          strictTags: (cfg.acceptance?.whenTags || []).join(', '),
          defaultIsolation: cfg.defaultIsolation || '',
          defaultTrack: cfg.defaultTrack || '',
          defaultDispatchTarget: cfg.defaultDispatchTarget || '',
          defaultConversationId: cfg.defaultConversationId || '',
          agentCompletePolicy: cfg.agentCompletePolicy || '',
          allowAgentMergeWorktree:
            typeof cfg.allowAgentMergeWorktree === 'boolean'
              ? String(cfg.allowAgentMergeWorktree)
              : '',
          uiVerificationPrompt: cfg.uiVerificationPrompt || '',
          maxFiles: Number(cfg.diffRisk?.maxFiles || 12),
          maxChangedLines: Number(cfg.diffRisk?.maxChangedLines || 500),
          qualityGates: Array.isArray(cfg.qualityGates)
            ? cfg.qualityGates.map((g) => ({
                originalId: g.id,
                cwd: g.cwd || '',
                id: g.id || '',
                name: g.name || '',
                command: g.command || '',
                timeoutSec: Number(g.timeoutSec || 120),
                required: g.required !== false,
                whenTags: Array.isArray(g.whenTags) ? g.whenTags.join(', ') : '',
              }))
            : [],
        };
        const d = state.projectConfigDraft;
        d.initial = JSON.stringify(d.qualityGates);
      }

      async function ensureProjectConfigLoaded(force = false) {
        const ws = resolveSettingsTargetWorkspace();
        if (!ws) {
          state.projectConfigInfo = null;
          state.projectConfigDraft = null;
          return;
        }
        if (!force && state.projectConfigInfo?.workspacePath === ws && state.projectConfigDraft?.workspacePath === ws) {
          return;
        }
        try {
          const res = await callUiAction('get_project_config', { workspacePath: ws });
          if (resolveSettingsTargetWorkspace() !== ws) return;
          state.projectConfigInfo = res.projectConfigInfo || null;
          initProjectConfigDraftFromInfo(state.projectConfigInfo);
          renderHeader();
        } catch {}
      }

      async function refreshRuntimeHealth(silent = true) {
        try {
          const res = await callUiAction('get_runtime_health', {});
          if (res?.runtimeHealth) {
            state.runtimeHealth = res.runtimeHealth;
          }
          if (!silent) showToast('状态已刷新');
        } catch (err) {
          if (!silent) showToast(err.message);
        }
      }

      function syncProjectConfigDraftFromDom() {
        const d = state.projectConfigDraft;
        if (!d) return;
        const strict = document.getElementById('projCfgStrict');
        if (strict) {
          d.strict = strict.checked;
          d.requiredGates = document.getElementById('projCfgRequired').value;
          d.strictTags = document.getElementById('projCfgStrictTags').value;
        }
        const isoEl = document.getElementById('projCfgIsolation');
        if (isoEl) d.defaultIsolation = isoEl.value;
        const trkEl = document.getElementById('projCfgTrack');
        if (trkEl) d.defaultTrack = trkEl.value;
        const dispTargetEl = document.getElementById('projCfgDispatchTarget');
        if (dispTargetEl) d.defaultDispatchTarget = dispTargetEl.value;
        const defConvEl = document.getElementById('projCfgDefaultConv');
        if (defConvEl) d.defaultConversationId = defConvEl.value;
        const polEl = document.getElementById('projCfgPolicy');
        if (polEl) d.agentCompletePolicy = polEl.value;
        const mrgEl = document.getElementById('projCfgMerge');
        if (mrgEl) d.allowAgentMergeWorktree = mrgEl.value;
        const uiPromptEl = document.getElementById('projCfgUiPrompt');
        if (uiPromptEl) d.uiVerificationPrompt = uiPromptEl.value;
        const maxFilesEl = document.getElementById('projCfgMaxFiles');
        if (maxFilesEl) d.maxFiles = Number(maxFilesEl.value) || 12;
        const maxLinesEl = document.getElementById('projCfgMaxLines');
        if (maxLinesEl) d.maxChangedLines = Number(maxLinesEl.value) || 500;

        document.querySelectorAll('[data-gate-row-idx]').forEach((card) => {
          const idx = Number(card.dataset.gateRowIdx);
          const g = d.qualityGates[idx];
          if (!g) return;
          const cwd = card.querySelector('[data-gate-field="cwd"]');
          if (cwd) g.cwd = cwd.value.trim();
          const idInp = card.querySelector('[data-gate-field="id"]');
          const nameInp = card.querySelector('[data-gate-field="name"]');
          const cmdInp = card.querySelector('[data-gate-field="command"]');
          const toInp = card.querySelector('[data-gate-field="timeoutSec"]');
          const reqInp = card.querySelector('[data-gate-field="required"]');
          const tagsInp = card.querySelector('[data-gate-field="whenTags"]');
          if (idInp) g.id = idInp.value.trim();
          if (nameInp) g.name = nameInp.value.trim();
          if (cmdInp) g.command = cmdInp.value;
          if (toInp) g.timeoutSec = Number(toInp.value) || 120;
          if (reqInp) g.required = Boolean(reqInp.checked);
          if (tagsInp) g.whenTags = tagsInp.value;
        });
      }

      function renderOverridePillHtml(fieldKey) {
        if (state.selectedProject === '__ALL__') return '';
        const info = state.projectConfigInfo;
        if (!info || info.workspacePath !== state.selectedProject) return '';
        const meta = info.overrideMatrix?.fields?.[fieldKey];
        if (!meta || meta.overriddenBy !== 'project') return '';
        return `<button type="button" class="override-badge" data-jump-settings-tab="project" title="当前项目 .taskboard.json 已覆盖此项">项目 .taskboard.json 已覆盖</button>`;
      }

      function formatBranchPreviewSample(preset, prefix) {
        const cleanPrefix = String(prefix || 'feat')
          .trim()
          .replace(/[^a-zA-Z0-9._-]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'feat';
        if (preset === 'task/id') return 'task/APP-12';
        if (preset === 'prefix/slug-id') return `${cleanPrefix}/fix-auth-token-APP-12`;
        if (preset === 'prefix/id') return `${cleanPrefix}/APP-12`;
        return 'task/fix-auth-token-APP-12';
      }

      function renderTemplatesPanelHtml() {
        const hasCustomizedBuiltin = (state.templates || []).some((tpl) => tpl.builtin && tpl.customized);
        return `
          <div class="section-header" style="margin-bottom:16px;">
            <div>
              <h2 style="font-size:16px;">任务模板设计</h2>
            </div>
            <div style="display:flex;align-items:center;gap:8px;">
              ${
                hasCustomizedBuiltin
                  ? `<button type="button" class="btn btn-outline btn-md" id="btnResetAllTemplates">恢复全部默认</button>`
                  : ''
              }
              <button type="button" class="btn btn-primary btn-md" id="btnNewCustomTpl">+ 新建模板</button>
            </div>
          </div>

          <div class="tpl-grid">
            ${state.templates
              .map(
                (tpl) => `
              <div class="tpl-gallery-card">
                <div class="tpl-card-head">
                  <span class="tpl-card-title">${esc(tpl.name)}</span>
                  <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
                    ${tpl.builtin && tpl.customized ? `<span class="tpl-modified-badge">已修改</span>` : ''}
                    <span class="tag">${esc(tpl.category)}</span>
                  </div>
                </div>
                <div class="tpl-card-summary">${esc(tpl.summary || '预设任务提纲')}</div>
                <div class="tpl-card-foot">
                  <button type="button" class="btn btn-xs btn-outline" data-use-tpl-now="${esc(tpl.id)}">使用</button>
                  <div style="display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end;">
                    <button type="button" class="btn btn-xs" data-edit-tpl="${esc(tpl.id)}">编辑</button>
                    <button type="button" class="btn btn-xs" data-clone-tpl="${esc(tpl.id)}">复制</button>
                    ${
                      tpl.builtin
                        ? tpl.customized
                          ? `<button type="button" class="btn btn-xs btn-outline" data-reset-tpl="${esc(tpl.id)}">恢复默认</button>`
                          : ''
                        : `<button type="button" class="btn btn-xs btn-danger" data-del-tpl="${esc(tpl.id)}">删除</button>`
                    }
                  </div>
                </div>
              </div>
            `
              )
              .join('')}
          </div>
        `;
      }

      function renderTagsPanelHtml() {
        const usageCounts = new Map();
        for (const task of currentRows() || []) {
          for (const tag of task.tags || []) {
            const k = tag.toLowerCase();
            usageCounts.set(k, (usageCounts.get(k) || 0) + 1);
          }
        }
        const colorOptionsHtml = (selectedColor) =>
          TAG_COLOR_OPTIONS.map(
            (c) => `<option value="${esc(c.key)}" ${selectedColor === c.key ? 'selected' : ''}>${esc(c.label)}</option>`
          ).join('');

        return `
          <div class="section-header" style="margin-bottom:16px;">
            <div>
              <h2 style="font-size:16px;">预设标签管理</h2>
            </div>
            <button type="button" class="btn btn-outline btn-md" id="btnResetTagCatalog">恢复默认</button>
          </div>

          <div class="setting-group" style="margin-bottom:14px;">
            <div class="setting-row" style="gap:10px;flex-wrap:wrap;padding:12px 14px;">
              <span id="newTagDotPreview" class="tag-dot-preview dtag-slate" title="圆点颜色预览"><span class="dtag-dot"></span></span>
              <input id="newTagNameInput" type="text" class="ag-input" maxlength="16" style="flex:1;min-width:160px;height:34px;padding:0 10px;" placeholder="新标签名称…" />
              <select id="newTagColorSelect" class="ag-select" style="width:94px;height:34px;">
                ${colorOptionsHtml('slate')}
              </select>
              <button type="button" class="btn btn-primary btn-md" id="btnAddTagDef">+ 添加</button>
            </div>
          </div>

          <div class="tag-mgr-list">
            ${(state.tagCatalog || [])
              .map((item) => {
                const cnt = usageCounts.get(item.name.toLowerCase()) || 0;
                return `
                  <div class="tag-mgr-row" data-tag-row="${esc(item.name)}">
                    <span class="tag-dot-preview dtag-${esc(item.color)}" data-tag-dot-preview title="圆点颜色预览"><span class="dtag-dot"></span></span>
                    <input
                      type="text"
                      class="ag-input"
                      maxlength="16"
                      value="${esc(item.name)}"
                      data-tag-rename-input="${esc(item.name)}"
                      style="flex:1;min-width:120px;max-width:220px;height:32px;padding:0 10px;font-size:13px;"
                    />
                    <select class="ag-select" data-tag-color-select="${esc(item.name)}" style="width:94px;height:32px;font-size:12.5px;">
                      ${colorOptionsHtml(item.color)}
                    </select>
                    <span class="tag-mgr-count">${cnt}</span>
                    <button type="button" class="btn btn-xs btn-outline" data-tag-save="${esc(item.name)}">保存</button>
                    <button type="button" class="btn btn-xs btn-danger" data-tag-delete="${esc(item.name)}" data-tag-count="${cnt}">删除</button>
                  </div>
                `;
              })
              .join('')}
          </div>
        `;
      }

      function openCatalogModal(tab = 'templates') {
        state.catalogOpen = true;
        state.catalogTab = tab === 'tags' ? 'tags' : 'templates';
        document.getElementById('catalogBackdrop').classList.remove('hidden');
        renderCatalogModal();
      }

      function closeCatalogModal() {
        state.catalogOpen = false;
        document.getElementById('catalogBackdrop').classList.add('hidden');
      }

      function renderCatalogModal() {
        const modal = document.getElementById('catalogModal');
        if (!modal || !state.catalogOpen) return;
        modal.innerHTML = `
          <div class="catalog-header">
            <div style="display:flex;align-items:center;gap:14px;">
              <div class="segmented" id="catalogTabSegmented">
                <button type="button" data-catalog-tab="templates" class="${state.catalogTab === 'templates' ? 'active' : ''}">模板 (${state.templates.length})</button>
                <button type="button" data-catalog-tab="tags" class="${state.catalogTab === 'tags' ? 'active' : ''}">标签 (${(state.tagCatalog || []).length})</button>
              </div>
            </div>
            <button type="button" class="btn btn-icon" id="closeCatalogBtn" title="关闭 (Esc)">✕</button>
          </div>
          <div class="catalog-body" id="catalogBody">
            ${state.catalogTab === 'tags' ? renderTagsPanelHtml() : renderTemplatesPanelHtml()}
          </div>
        `;
      }

      function renderSettingsPane() {
        const validTabs = new Set(['general', 'execution', 'automation', 'project', 'connectors']);
        if (!validTabs.has(state.settingsTab)) {
          state.settingsTab = 'general';
        }

        document.querySelectorAll('#settingsNav button[data-tab]').forEach((b) => {
          b.classList.toggle('active', b.dataset.tab === state.settingsTab);
        });

        const p = state.preferences;
        const box = document.getElementById('settingsContent');

        if (state.settingsTab === 'general') {
          const upd = state.updateStatus || {};
          const curVer = upd.currentVersion ? `v${upd.currentVersion}` : 'v0.25.0';

          box.innerHTML = `
            <div class="settings-pane">
              <div class="section-header"><h2>通用与外观</h2></div>

              <div class="setting-group">
                <div class="setting-row">
                  <div class="setting-label"><strong>默认视图</strong></div>
                  <select class="ag-select" data-pref-select="defaultLayout" style="height:34px;min-width:160px;">
                    <option value="overview" ${p.defaultLayout === 'overview' ? 'selected' : ''}>总览</option>
                    <option value="kanban" ${(p.defaultLayout || 'kanban') === 'kanban' ? 'selected' : ''}>看板</option>
                    <option value="list" ${p.defaultLayout === 'list' ? 'selected' : ''}>列表</option>
                    <option value="triage" ${p.defaultLayout === 'triage' ? 'selected' : ''}>工单</option>
                  </select>
                </div>
                <div class="setting-row">
                  <div class="setting-label"><strong>外观主题</strong></div>
                  <select class="ag-select" data-pref-select="theme" style="height:34px;min-width:160px;">
                    <option value="auto" ${p.theme === 'auto' ? 'selected' : ''}>跟随应用</option>
                    <option value="dark" ${p.theme === 'dark' ? 'selected' : ''}>深色</option>
                    <option value="light" ${p.theme === 'light' ? 'selected' : ''}>浅色</option>
                  </select>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>紧凑模式</strong>
                    <span>适合窄侧边栏常驻</span>
                  </div>
                  <label class="switch">
                    <input type="checkbox" data-pref-toggle="compactMode" ${p.compactMode ? 'checked' : ''} />
                    <span class="slider"></span>
                  </label>
                </div>
                <div class="setting-row">
                  <div class="setting-label"><strong>对话变更自动同步</strong></div>
                  <label class="switch">
                    <input type="checkbox" data-pref-toggle="autoRefreshBoard" ${p.autoRefreshBoard !== false ? 'checked' : ''} />
                    <span class="slider"></span>
                  </label>
                </div>
                <div class="setting-row">
                  <div class="setting-label"><strong>已完成列保留条数</strong></div>
                  <select class="ag-select" data-pref-number="doneColumnLimit" style="height:34px;min-width:110px;">
                    ${[20, 50, 100, 200]
                      .map((n) => `<option value="${n}" ${Number(p.doneColumnLimit) === n ? 'selected' : ''}>${n} 条</option>`)
                      .join('')}
                  </select>
                </div>
              </div>

              <details class="maint-fold">
                <summary>
                  <span>版本更新与数据维护（${esc(curVer)}）</span>
                  <span>展开</span>
                </summary>
                <div class="maint-fold-body">
                  <div class="setting-row">
                    <div class="setting-label">
                      <strong>插件更新</strong>
                      <span>${upd.hasUpdate ? `有新版本 v${esc(upd.latestVersion || '')}` : '从 GitHub 检查更新'}</span>
                    </div>
                    <div style="display:flex;gap:8px;">
                      <button type="button" class="btn btn-outline btn-xs" id="btnCheckUpdate">检查</button>
                      <button type="button" class="btn ${upd.hasUpdate ? 'btn-primary' : 'btn-outline'} btn-xs" id="btnApplyUpdate">更新</button>
                    </div>
                  </div>
                  <div class="setting-row">
                    <div class="setting-label"><strong>数据备份</strong></div>
                    <div style="display:flex;gap:8px;">
                      <button type="button" class="btn btn-outline btn-xs" id="btnExportBackup">导出 JSON</button>
                      <input type="file" id="importFileInput" accept=".json" class="hidden" />
                      <button type="button" class="btn btn-outline btn-xs" id="btnTriggerImport">恢复…</button>
                    </div>
                  </div>
                  <div class="setting-row">
                    <div class="setting-label"><strong>残留分支目录 (.worktrees)</strong></div>
                    <div style="display:flex;gap:8px;">
                      <button type="button" class="btn btn-outline btn-xs" id="btnScanUnused">扫描</button>
                      <button type="button" class="btn btn-outline btn-xs" id="btnCleanUnused">清理</button>
                    </div>
                  </div>
                  <div id="maintResultBox" class="pre-block hidden" style="margin:10px 16px;"></div>
                </div>
              </details>
            </div>
          `;
        } else if (state.settingsTab === 'execution') {
          const defModelVal = getDefaultModelSelectValue();
          const defEffortVal = p.defaultReasoningEffort || 'auto';
          const usesCustomPrefix = String(p.branchPreset || '').startsWith('prefix/');
          const sampleBranch = formatBranchPreviewSample(p.branchPreset, p.branchPrefix);

          box.innerHTML = `
            <div class="settings-pane">
              <div class="section-header"><h2>AI 与分支</h2></div>

              <div class="setting-group">
                <div class="setting-row">
                  <div class="setting-label"><strong>默认模型</strong></div>
                  <select class="ag-select" id="prefDefaultModel" data-pref-select="defaultModelSelect" style="min-width:190px;height:34px;">
                    ${buildModelSelectOptionsHtml(defModelVal)}
                  </select>
                </div>
                <div class="setting-row">
                  <div class="setting-label"><strong>思考强度</strong></div>
                  <select class="ag-select" id="prefDefaultEffort" data-pref-select="defaultReasoningEffort" style="min-width:190px;height:34px;">
                    ${buildEffortSelectOptionsHtml(defModelVal, defEffortVal)}
                  </select>
                </div>
                <div class="setting-row">
                  <div class="setting-label"><strong>默认执行方式 ${renderOverridePillHtml('defaultTrack')}</strong></div>
                  <select class="ag-select" data-pref-select="defaultTrack" style="min-width:190px;height:34px;">
                    <option value="fast" ${p.defaultTrack === 'fast' ? 'selected' : ''}>直接执行</option>
                    <option value="slow" ${p.defaultTrack === 'slow' ? 'selected' : ''}>先确认方案</option>
                  </select>
                </div>
              </div>

              <div class="setting-group">
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>独立分支隔离 (Git Worktree) ${renderOverridePillHtml('defaultIsolation')}</strong>
                    <span>并行任务互不干扰</span>
                  </div>
                  <select class="ag-select" data-pref-select="defaultIsolation" style="min-width:190px;height:34px;">
                    <option value="worktree" ${p.defaultIsolation === 'worktree' ? 'selected' : ''}>开启独立分支</option>
                    <option value="direct" ${p.defaultIsolation === 'direct' ? 'selected' : ''}>原目录直接改</option>
                  </select>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>分支命名</strong>
                    <div class="branch-preview-chip" id="branchFormatPreviewChip">${esc(sampleBranch)}</div>
                  </div>
                  <select class="ag-select" id="prefBranchPreset" data-pref-select="branchPreset" style="min-width:190px;height:34px;">
                    <option value="task/slug-id" ${p.branchPreset === 'task/slug-id' ? 'selected' : ''}>task/标题-编号</option>
                    <option value="task/id" ${p.branchPreset === 'task/id' ? 'selected' : ''}>task/编号</option>
                    <option value="prefix/slug-id" ${p.branchPreset === 'prefix/slug-id' ? 'selected' : ''}>前缀/标题-编号</option>
                    <option value="prefix/id" ${p.branchPreset === 'prefix/id' ? 'selected' : ''}>前缀/编号</option>
                  </select>
                </div>
                <div class="setting-row" style="${usesCustomPrefix ? '' : 'opacity:0.65;'}">
                  <div class="setting-label"><strong>分支前缀</strong></div>
                  <div style="display:flex;align-items:center;gap:8px;">
                    <input
                      id="prefBranchPrefixInput"
                      type="text"
                      class="ag-input"
                      maxlength="24"
                      value="${esc(p.branchPrefix || 'feat')}"
                      placeholder="feat"
                      style="width:110px;height:33px;font-family:var(--ag-font-mono);"
                    />
                    <button type="button" class="btn btn-outline btn-xs" id="btnSaveBranchPrefix">保存</button>
                  </div>
                </div>
                <div class="setting-row">
                  <div class="setting-label"><strong>完结时允许 Agent 自动合并分支 ${renderOverridePillHtml('allowAgentMergeWorktree')}</strong></div>
                  <label class="switch">
                    <input type="checkbox" data-pref-toggle="allowAgentMergeWorktree" ${p.allowAgentMergeWorktree ? 'checked' : ''} />
                    <span class="slider"></span>
                  </label>
                </div>
              </div>
            </div>
          `;
        } else if (state.settingsTab === 'automation') {
          const rh = state.runtimeHealth || {};
          const agentApiOk = Boolean(rh.agentApi?.available);

          box.innerHTML = `
            <div class="settings-pane">
              <div class="section-header"><h2>自动化护栏</h2></div>

              <div class="setting-group">
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>默认派发会话位置 ${renderOverridePillHtml('defaultDispatchTarget')}</strong>
                    <span>控制新建与执行任务时的默认会话归属</span>
                  </div>
                  <select class="ag-select" data-pref-select="defaultDispatchTarget" style="height:34px;min-width:228px;">
                    <option value="project" ${(p.defaultDispatchTarget || 'project') === 'project' ? 'selected' : ''}>优先在对应项目中执行</option>
                    <option value="dispatcher" ${p.defaultDispatchTarget === 'dispatcher' ? 'selected' : ''}>使用 taskboard/dispatcher 后台空间</option>
                  </select>
                </div>
                <div class="setting-row" style="${p.defaultDispatchTarget === 'dispatcher' ? 'opacity:0.62;' : ''}">
                  <div class="setting-label">
                    <strong>全屏或跨项目无法直接新建项目会话时</strong>
                    <span>在项目侧边栏打开看板时可直接新建项目会话</span>
                  </div>
                  <select class="ag-select" data-pref-select="projectGlobalFallback" style="height:34px;min-width:228px;">
                    <option value="ask" ${(p.projectGlobalFallback || 'ask') === 'ask' ? 'selected' : ''}>弹窗选择该项目会话或后台空间</option>
                    <option value="reuse_recent" ${p.projectGlobalFallback === 'reuse_recent' ? 'selected' : ''}>自动复用该项目最近一次会话</option>
                    <option value="dispatcher" ${p.projectGlobalFallback === 'dispatcher' ? 'selected' : ''}>自动回退到 taskboard/dispatcher</option>
                  </select>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>验收确认方式 ${renderOverridePillHtml('agentCompletePolicy')}</strong>
                  </div>
                  <select class="ag-select" data-pref-select="agentCompletePolicy" style="height:34px;min-width:210px;">
                    <option value="ui_only" ${p.agentCompletePolicy === 'ui_only' ? 'selected' : ''}>仅在看板手动点完成</option>
                    <option value="chat_confirmed" ${(p.agentCompletePolicy || 'chat_confirmed') === 'chat_confirmed' ? 'selected' : ''}>对话里确认后即可完结</option>
                    <option value="auto_on_pass" ${p.agentCompletePolicy === 'auto_on_pass' ? 'selected' : ''}>测试通过后自动完结</option>
                  </select>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>主目录误改保护</strong>
                    <span>独立分支任务禁止改主目录</span>
                  </div>
                  <label class="switch">
                    <input type="checkbox" data-pref-toggle="enableWorktreeFence" ${p.enableWorktreeFence ? 'checked' : ''} />
                    <span class="slider"></span>
                  </label>
                </div>
                <div class="setting-row">
                  <div class="setting-label"><strong>未完成前置任务时禁止提前执行</strong></div>
                  <label class="switch">
                    <input type="checkbox" data-pref-toggle="enableDependencies" ${p.enableDependencies ? 'checked' : ''} />
                    <span class="slider"></span>
                  </label>
                </div>
                <div class="setting-row">
                  <div class="setting-label"><strong>对话结束前提醒提交报告</strong></div>
                  <label class="switch">
                    <input type="checkbox" data-pref-toggle="enableStopGate" ${p.enableStopGate ? 'checked' : ''} />
                    <span class="slider"></span>
                  </label>
                </div>
              </div>

              <details class="maint-fold">
                <summary>
                  <span>更多高级选项</span>
                  <span>展开</span>
                </summary>
                <div class="maint-fold-body">
                  <div class="setting-row">
                    <div class="setting-label">
                      <strong>提交报告后自动拉起 AI 复审</strong>
                    </div>
                    <label class="switch">
                      <input type="checkbox" data-pref-toggle="enableAutoCodeReview" ${p.enableAutoCodeReview ? 'checked' : ''} />
                      <span class="slider"></span>
                    </label>
                  </div>
                  <div class="setting-row">
                    <div class="setting-label">
                      <strong>日常对话自动建卡</strong>
                      <span>实验项，建议保持关闭</span>
                    </div>
                    <label class="switch">
                      <input type="checkbox" data-pref-toggle="autoCaptureSessions" ${p.autoCaptureSessions ? 'checked' : ''} />
                      <span class="slider"></span>
                    </label>
                  </div>
                  <div class="setting-row" style="flex-direction:column;align-items:stretch;gap:8px;">
                    <div class="setting-label"><strong>全局 UI 截图验收指令（可选） ${renderOverridePillHtml('uiVerificationPrompt')}</strong></div>
                    <textarea id="uiVerifyPromptInput" class="ag-textarea" style="min-height:68px;" placeholder="留空使用默认指引…">${esc(p.uiVerificationPrompt || '')}</textarea>
                    <div style="display:flex;justify-content:flex-end;gap:8px;">
                      ${p.uiVerificationPrompt ? '<button type="button" class="btn btn-outline btn-xs" id="btnClearUiVerifyPrompt">清空</button>' : ''}
                      <button type="button" class="btn btn-primary btn-xs" id="btnSaveUiVerifyPrompt">保存</button>
                    </div>
                  </div>
                  <div class="setting-row">
                    <div class="setting-label">
                      <span>引擎：${rh.sqliteEngine === 'node:sqlite' ? 'node:sqlite' : 'SQLite CLI'} · 定时后台 CLI：${agentApiOk ? '已安装' : '未安装（不影响看板操作）'}</span>
                    </div>
                    <button type="button" class="btn btn-outline btn-xs" id="btnRefreshRuntimeHealth">刷新</button>
                  </div>
                </div>
              </details>
            </div>
          `;
        } else if (state.settingsTab === 'project') {
          const targetWs = resolveSettingsTargetWorkspace();
          if (targetWs && state.projectConfigInfo?.workspacePath !== targetWs) {
            box.innerHTML = `<div class="settings-pane"><div class="col-empty" style="padding:48px 0;">加载中…</div></div>`;
            ensureProjectConfigLoaded(true).then(() => renderSettingsPane());
            return;
          }

          if (!targetWs || state.projects.length === 0) {
            box.innerHTML = `
              <div class="settings-pane">
                <div class="section-header"><h2>项目规则</h2></div>
                <div class="setting-group"><div class="col-empty" style="padding:36px 20px;">请先在顶部添加项目</div></div>
              </div>
            `;
            return;
          }

          const info = state.projectConfigInfo || {};
          if (!state.projectConfigDraft || state.projectConfigDraft.workspacePath !== targetWs) {
            initProjectConfigDraftFromInfo(info);
          }
          const d = state.projectConfigDraft;
          const targetProjMeta = state.projects.find((proj) => proj.path === targetWs);
          const targetSessions = targetProjMeta?.recentSessions || [];
          const hasCustomDefaultConv =
            d.defaultConversationId && !targetSessions.some((s) => s.id === d.defaultConversationId);

          box.innerHTML = `
            <div class="settings-pane">
              <div class="section-header" style="flex-wrap:wrap;gap:12px;">
                <h2>项目规则</h2>
                <select id="settingsProjectTargetSelect" class="ag-select" style="height:34px;min-width:170px;">
                  ${state.projects
                    .map(
                      (proj) =>
                        `<option value="${esc(proj.path)}" ${proj.path === targetWs ? 'selected' : ''}>${esc(proj.name)}</option>`
                    )
                    .join('')}
                </select>
              </div>

              <div class="setting-group">
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>AGENTS.md 规范文件</strong>
                    <span>${info.hasAgentsMd ? `已存在 (${info.agentsMdLines || 0} 行)` : '未创建'}</span>
                  </div>
                  ${
                    info.hasAgentsMd
                      ? `<label class="switch" title="新建任务自动关联"><input type="checkbox" data-pref-toggle="autoBindAgentsMd" ${p.autoBindAgentsMd !== false ? 'checked' : ''} /><span class="slider"></span></label>`
                      : `<button type="button" class="btn btn-outline btn-xs" id="btnSettingsInitAgentsMd">+ 创建模板</button>`
                  }
                </div>
                <div class="setting-row">
                  <div class="setting-label"><strong>目录策略覆盖</strong></div>
                  <select id="projCfgIsolation" class="ag-select" style="height:34px;min-width:190px;">
                    <option value="" ${!d.defaultIsolation ? 'selected' : ''}>跟随全局</option>
                    <option value="worktree" ${d.defaultIsolation === 'worktree' ? 'selected' : ''}>独立分支 (Worktree)</option>
                    <option value="direct" ${d.defaultIsolation === 'direct' ? 'selected' : ''}>原目录直连</option>
                  </select>
                </div>
                <div class="setting-row">
                  <div class="setting-label"><strong>执行方式覆盖</strong></div>
                  <select id="projCfgTrack" class="ag-select" style="height:34px;min-width:190px;">
                    <option value="" ${!d.defaultTrack ? 'selected' : ''}>跟随全局</option>
                    <option value="fast" ${d.defaultTrack === 'fast' ? 'selected' : ''}>直接执行</option>
                    <option value="slow" ${d.defaultTrack === 'slow' ? 'selected' : ''}>先确认方案</option>
                  </select>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>派发会话位置覆盖</strong>
                    <span>控制此项目任务在何处启动执行</span>
                  </div>
                  <select id="projCfgDispatchTarget" class="ag-select" style="height:34px;min-width:210px;">
                    <option value="" ${!d.defaultDispatchTarget ? 'selected' : ''}>跟随全局</option>
                    <option value="project" ${d.defaultDispatchTarget === 'project' ? 'selected' : ''}>优先在对应项目中执行</option>
                    <option value="dispatcher" ${d.defaultDispatchTarget === 'dispatcher' ? 'selected' : ''}>使用 taskboard/dispatcher 后台空间</option>
                  </select>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>项目默认承接会话（可选）</strong>
                    <span>指定后，默认派发与定时任务可直接投递至该会话</span>
                  </div>
                  <select id="projCfgDefaultConv" class="ag-select" style="height:34px;min-width:210px;max-width:260px;">
                    <option value="" ${!d.defaultConversationId ? 'selected' : ''}>不指定（优先新建或按回退策略）</option>
                    ${targetSessions
                      .map(
                        (s) =>
                          `<option value="${esc(s.id)}" ${d.defaultConversationId === s.id ? 'selected' : ''}>${esc(s.title)}</option>`
                      )
                      .join('')}
                    ${hasCustomDefaultConv ? `<option value="${esc(d.defaultConversationId)}" selected>${esc(d.defaultConversationId)}</option>` : ''}
                  </select>
                </div>
                <div class="setting-row">
                  <div class="setting-label"><strong>验收方式覆盖</strong></div>
                  <select id="projCfgPolicy" class="ag-select" style="height:34px;min-width:190px;">
                    <option value="" ${!d.agentCompletePolicy ? 'selected' : ''}>跟随全局</option>
                    <option value="ui_only" ${d.agentCompletePolicy === 'ui_only' ? 'selected' : ''}>仅看板手动点完成</option>
                    <option value="chat_confirmed" ${d.agentCompletePolicy === 'chat_confirmed' ? 'selected' : ''}>对话确认后完结</option>
                    <option value="auto_on_pass" ${d.agentCompletePolicy === 'auto_on_pass' ? 'selected' : ''}>测试通过自动完结</option>
                  </select>
                </div>
                <div class="setting-row">
                  <div class="setting-label"><strong>自动合并分支覆盖</strong></div>
                  <select id="projCfgMerge" class="ag-select" style="height:34px;min-width:190px;">
                    <option value="" ${d.allowAgentMergeWorktree === '' ? 'selected' : ''}>跟随全局</option>
                    <option value="true" ${d.allowAgentMergeWorktree === 'true' ? 'selected' : ''}>允许自动合并</option>
                    <option value="false" ${d.allowAgentMergeWorktree === 'false' ? 'selected' : ''}>禁止自动合并</option>
                  </select>
                </div>
              </div>

              <div class="settings-group-block">
                <div class="settings-group-heading">
                  <span>自动测试门禁（提交报告时运行）</span>
                  <div style="display:flex;gap:6px;">
                    <button type="button" class="btn btn-xs btn-outline" data-add-preset-gate="test">+ npm test</button>
                    <button type="button" class="btn btn-xs btn-outline" id="btnAddProjectGate">+ 自定义</button>
                  </div>
                </div>
                <div class="setting-group">
                  ${
                    d.qualityGates.length === 0
                      ? `<div class="col-empty" style="padding:18px;">未配置（可选）</div>`
                      : `<div class="gate-editor-list">
                           ${d.qualityGates
                             .map(
                               (g, idx) => `
                             <div class="gate-item-card" data-gate-row-idx="${idx}">
                               <div class="gate-item-grid">
                                 <input type="text" class="ag-input" data-gate-field="id" value="${esc(g.id)}" placeholder="ID" style="height:31px;font-family:var(--ag-font-mono);font-size:12px;" />
                                 <input type="text" class="ag-input" data-gate-field="name" value="${esc(g.name)}" placeholder="名称" style="height:31px;font-size:12.5px;" />
                                 <input type="number" class="ag-input" data-gate-field="timeoutSec" value="${Number(g.timeoutSec) || 120}" min="5" max="600" style="height:31px;font-size:12px;" title="超时(秒)" />
                                 <div style="display:flex;align-items:center;gap:8px;justify-content:flex-end;">
                                   <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer;">
                                     <input type="checkbox" data-gate-field="required" ${g.required !== false ? 'checked' : ''} />
                                     <span>必过</span>
                                   </label>
                                   <button type="button" class="btn btn-xs btn-danger" data-remove-gate-idx="${idx}">✕</button>
                                 </div>
                               </div>
                               <input type="text" class="ag-input" data-gate-field="cwd" aria-label="门禁工作目录" value="${esc(g.cwd || '')}" placeholder="工作目录（相对项目根目录，留空使用根目录）" style="width:100%;margin-top:8px" />
                               <div class="gate-item-cmd-row">
                                 <input type="text" class="ag-input" data-gate-field="command" value="${esc(g.command)}" placeholder="执行命令，如 npm test" style="height:32px;font-family:var(--ag-font-mono);font-size:12.5px;" />
                                 <input type="text" class="ag-input" data-gate-field="whenTags" value="${esc(g.whenTags)}" placeholder="限定标签(可选)" style="height:32px;font-size:12px;" />
                               </div>
                             </div>
                           `
                             )
                             .join('')}
                         </div>`
                  }
                </div>
              </div>

              <div class="setting-group">
                <div class="setting-row">
                  <label for="projCfgStrict" class="setting-label"><strong>严格验收</strong>
                    <span>开启后，人工验收也必须通过指定门禁并提供逐项证据。已进入严格验收的任务继续保留要求。</span>
                  </label>
                  <input type="checkbox" id="projCfgStrict" ${d.strict ? 'checked' : ''} />
                </div>
                <div class="setting-row">
                  <label for="projCfgRequired">必需门禁 ID</label>
                  <input class="ag-input" id="projCfgRequired" style="width:55%" placeholder="多个 ID 用逗号分隔" value="${esc(d.requiredGates)}" />
                </div>
                <div class="setting-row">
                  <label for="projCfgStrictTags">适用标签</label>
                  <input class="ag-input" id="projCfgStrictTags" style="width:55%" placeholder="留空适用于全部任务" value="${esc(d.strictTags)}" />
                </div>
                <div class="setting-row"><div class="setting-label"><span>AI 自主完结需要适用的必需门禁、当前版本和逐项证据。未配置门禁时请人工验收。批准方案始终需要人工同意。</span></div></div>
              </div>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding-top:2px;">
                <div>
                  ${
                    info.parseError ? `<div role="alert">配置解析失败，请修复文件后重新加载。${esc(info.parseError)}</div>` :
                    info.exists
                      ? `<button type="button" class="btn btn-outline btn-md" id="btnResetProjectConfig">恢复跟随全局</button>`
                      : ''
                  }
                </div>
                <button type="button" class="btn btn-outline btn-md" id="btnReloadProjectConfig">重新加载</button>
                <button type="button" class="btn btn-primary btn-md" id="btnSaveProjectConfig" ${info.parseError ? 'disabled' : ''}>保存项目规则</button>
              </div>
            </div>
          `;
        } else if (state.settingsTab === 'connectors') {
          if (typeof renderConnectorsSettingsPane === 'function') {
            renderConnectorsSettingsPane(box);
          }
        }
      }
