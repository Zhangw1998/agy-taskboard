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
        const newColor = state.newTagColor || 'blue';
        const newC = tagColorAttrs(newColor);

        return `
          <div class="section-header" style="margin-bottom:14px;">
            <div>
              <h2 style="font-size:16px;">预设标签管理</h2>
              <p style="font-size:12px;color:var(--ag-text-tertiary);margin-top:2px;">点击色点可从预设色板或自定义选色盘换色；修改名称后回车保存。</p>
            </div>
            <button type="button" class="btn btn-outline btn-md" id="btnResetTagCatalog">恢复默认</button>
          </div>

          <div class="tag-mgr-create">
            <button
              type="button"
              id="newTagColorTrigger"
              class="tag-color-trigger ${newC.cls}"
              ${newC.style ? `style="${newC.style}"` : ''}
              data-open-tag-color-picker="__NEW__"
              data-current-color="${esc(newC.value)}"
              title="点击选择标签颜色"
            ><span class="dtag-dot"></span></button>
            <input id="newTagNameInput" type="text" class="ag-input" maxlength="16" style="flex:1;min-width:140px;height:30px;padding:0 10px;" placeholder="新标签名称…" />
            <button type="button" class="btn btn-primary btn-sm" id="btnAddTagDef" style="height:30px;padding:0 14px;">+ 添加</button>
          </div>

          <div class="tag-mgr-list">
            ${(state.tagCatalog || [])
              .map((item) => {
                const cnt = usageCounts.get(item.name.toLowerCase()) || 0;
                const c = tagColorAttrs(item.color);
                return `
                  <div class="tag-mgr-row" data-tag-row="${esc(item.name)}" data-tag-color="${esc(c.value)}">
                    <button
                      type="button"
                      class="tag-color-trigger ${c.cls}"
                      ${c.style ? `style="${c.style}"` : ''}
                      data-open-tag-color-picker="${esc(item.name)}"
                      data-current-color="${esc(c.value)}"
                      title="点击更换颜色"
                    ><span class="dtag-dot"></span></button>
                    <input
                      type="text"
                      class="ag-input tag-mgr-name-input"
                      maxlength="16"
                      value="${esc(item.name)}"
                      data-tag-rename-input="${esc(item.name)}"
                    />
                    <button type="button" class="btn btn-xs btn-primary tag-mgr-save-btn hidden" data-tag-save="${esc(item.name)}">保存</button>
                    <span class="tag-mgr-count" title="当前在 ${cnt} 张任务中使用">${cnt}</span>
                    <button type="button" class="tag-mgr-del-btn" data-tag-delete="${esc(item.name)}" data-tag-count="${cnt}" title="删除标签">✕</button>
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
          const curVer = upd.currentVersion ? `v${upd.currentVersion}` : 'v0.26.0';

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
          const sidecarOk = Boolean(rh.sidecar?.active);

          box.innerHTML = `
            <div class="conn-page">
              <div class="section-header" style="margin-bottom:0;">
                <div>
                  <h2>派发与验收</h2>
                  <p>控制任务默认在哪个会话执行、如何完成验收，以及日常防误操作保护。</p>
                </div>
              </div>

              <div class="setting-group">
                <div class="conn-group-head">
                  <div class="conn-group-title"><span>会话派发</span></div>
                  <span style="font-size:12px;color:var(--ag-text-tertiary);">可被单个项目的「项目规则」单独覆盖</span>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>默认派发位置 ${renderOverridePillHtml('defaultDispatchTarget')}</strong>
                    <span>决定新建并执行任务时，默认把消息发往哪里</span>
                  </div>
                  <select class="ag-select" data-pref-select="defaultDispatchTarget" style="height:34px;min-width:230px;">
                    <option value="project" ${(p.defaultDispatchTarget || 'project') === 'project' ? 'selected' : ''}>优先在对应项目中执行</option>
                    <option value="dispatcher" ${p.defaultDispatchTarget === 'dispatcher' ? 'selected' : ''}>使用后台独立空间 (dispatcher)</option>
                  </select>
                </div>
                <div class="setting-row" style="${p.defaultDispatchTarget === 'dispatcher' ? 'opacity:0.58;' : ''}">
                  <div class="setting-label">
                    <strong>全屏或跨项目无法直接新建会话时</strong>
                    <span>在对应项目侧边栏打开看板时，可直接在该项目内新开对话</span>
                  </div>
                  <select class="ag-select" data-pref-select="projectGlobalFallback" style="height:34px;min-width:230px;">
                    <option value="ask" ${(p.projectGlobalFallback || 'ask') === 'ask' ? 'selected' : ''}>弹窗选择该项目已有会话</option>
                    <option value="reuse_recent" ${p.projectGlobalFallback === 'reuse_recent' ? 'selected' : ''}>自动复用该项目最近一次会话</option>
                    <option value="dispatcher" ${p.projectGlobalFallback === 'dispatcher' ? 'selected' : ''}>自动改用后台独立空间</option>
                  </select>
                </div>
              </div>

              <div class="setting-group">
                <div class="conn-group-head">
                  <div class="conn-group-title"><span>验收与防误改保护</span></div>
                  <span style="font-size:12px;color:var(--ag-text-tertiary);">保障并行开发安全，防止漏测或改错目录</span>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>验收确认方式 ${renderOverridePillHtml('agentCompletePolicy')}</strong>
                    <span>控制 AI 完成开发并提交报告后，如何标记任务为已完成</span>
                  </div>
                  <select class="ag-select" data-pref-select="agentCompletePolicy" style="height:34px;min-width:230px;">
                    <option value="ui_only" ${p.agentCompletePolicy === 'ui_only' ? 'selected' : ''}>仅在看板手动点完成</option>
                    <option value="chat_confirmed" ${(p.agentCompletePolicy || 'chat_confirmed') === 'chat_confirmed' ? 'selected' : ''}>对话里确认后即可完结</option>
                    <option value="auto_on_pass" ${p.agentCompletePolicy === 'auto_on_pass' ? 'selected' : ''}>检查通过后自动完结</option>
                  </select>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>主目录误改保护</strong>
                    <span>开启后，独立分支（Worktree）任务禁止修改主工作区文件</span>
                  </div>
                  <label class="switch">
                    <input type="checkbox" data-pref-toggle="enableWorktreeFence" ${p.enableWorktreeFence ? 'checked' : ''} />
                    <span class="slider"></span>
                  </label>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>前置依赖拦截</strong>
                    <span>当任务还有未完成的前置依赖时，阻止提前领取或派发</span>
                  </div>
                  <label class="switch">
                    <input type="checkbox" data-pref-toggle="enableDependencies" ${p.enableDependencies ? 'checked' : ''} />
                    <span class="slider"></span>
                  </label>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>结束前提醒提交报告</strong>
                    <span>AI 结束对话时若仍持有进行中任务，提醒先提交执行报告</span>
                  </div>
                  <label class="switch">
                    <input type="checkbox" data-pref-toggle="enableStopGate" ${p.enableStopGate ? 'checked' : ''} />
                    <span class="slider"></span>
                  </label>
                </div>
              </div>

              <details class="maint-fold">
                <summary>
                  <span>高级选项与后台状态</span>
                  <span>展开</span>
                </summary>
                <div class="maint-fold-body">
                  <div class="setting-row">
                    <div class="setting-label">
                      <strong>提交报告后自动拉起 AI 独立复审</strong>
                      <span>由只读审查角色检查改动风险与遗漏</span>
                    </div>
                    <label class="switch">
                      <input type="checkbox" data-pref-toggle="enableAutoCodeReview" ${p.enableAutoCodeReview ? 'checked' : ''} />
                      <span class="slider"></span>
                    </label>
                  </div>
                  <div class="setting-row">
                    <div class="setting-label">
                      <strong>日常对话自动建卡</strong>
                      <span>实验功能，建议保持关闭以免产生零碎卡片</span>
                    </div>
                    <label class="switch">
                      <input type="checkbox" data-pref-toggle="autoCaptureSessions" ${p.autoCaptureSessions ? 'checked' : ''} />
                      <span class="slider"></span>
                    </label>
                  </div>
                  <div class="setting-row" style="flex-direction:column;align-items:stretch;gap:8px;">
                    <div class="setting-label">
                      <strong>全局 UI 截图验收指引（可选） ${renderOverridePillHtml('uiVerificationPrompt')}</strong>
                      <span>附加给带 UI 标签任务的通用检查提示</span>
                    </div>
                    <textarea id="uiVerifyPromptInput" class="ag-textarea" style="min-height:68px;" placeholder="留空使用内置默认指引…">${esc(p.uiVerificationPrompt || '')}</textarea>
                    <div style="display:flex;justify-content:flex-end;gap:8px;">
                      ${p.uiVerificationPrompt ? '<button type="button" class="btn btn-outline btn-xs" id="btnClearUiVerifyPrompt">清空</button>' : ''}
                      <button type="button" class="btn btn-primary btn-xs" id="btnSaveUiVerifyPrompt">保存</button>
                    </div>
                  </div>
                  <div class="setting-row">
                    <div class="runtime-health-strip">
                      <span class="runtime-health-pill"><span class="conn-health-dot" style="margin-top:0;"></span>数据库：${rh.sqliteEngine === 'node:sqlite' ? 'node:sqlite' : 'SQLite CLI'}</span>
                      <span class="runtime-health-pill"><span class="conn-health-dot ${sidecarOk ? '' : 'is-disabled'}" style="margin-top:0;"></span>后台服务：${sidecarOk ? '运行中' : '未连接'}</span>
                      <span class="runtime-health-pill"><span class="conn-health-dot ${agentApiOk ? '' : 'is-disabled'}" style="margin-top:0;"></span>agentapi：${agentApiOk ? '已就绪' : '未检测到'}</span>
                    </div>
                    <button type="button" class="btn btn-outline btn-xs" id="btnRefreshRuntimeHealth">刷新状态</button>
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
              <div class="conn-page">
                <div class="section-header" style="margin-bottom:0;">
                  <div>
                    <h2>项目规则</h2>
                    <p>为单个项目配置专属目录策略、派发会话与自动检查命令。</p>
                  </div>
                </div>
                <div class="setting-group"><div class="conn-empty-row">请先在顶部项目下拉中添加本地项目目录。</div></div>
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
            <div class="conn-page">
              <div class="section-header" style="margin-bottom:0;flex-wrap:wrap;gap:12px;">
                <div>
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                    <h2 style="margin-bottom:0;">项目规则</h2>
                    <span class="triage-row-tag" style="${info.exists && !info.parseError ? 'background:var(--ag-accent-subtle);color:var(--ag-accent);' : ''}">
                      ${info.parseError ? '配置解析错误' : info.exists ? '已定制 .taskboard.json' : '跟随全局默认'}
                    </span>
                  </div>
                  <p style="margin-top:4px;">配置保存在所选项目根目录的 <code class="mono-id">.taskboard.json</code>，仅覆盖留空以外的项目设置。</p>
                </div>
                <select id="settingsProjectTargetSelect" class="ag-select" style="height:34px;min-width:185px;background-color:var(--tb-control-bg);">
                  ${state.projects
                    .map(
                      (proj) =>
                        `<option value="${esc(proj.path)}" ${proj.path === targetWs ? 'selected' : ''}>${esc(proj.name)}</option>`
                    )
                    .join('')}
                </select>
              </div>

              ${
                info.parseError
                  ? `<div class="conn-test-banner is-err" role="alert">配置解析失败，请先修复该项目的 .taskboard.json 后点击「重新加载」：${esc(info.parseError)}</div>`
                  : ''
              }

              <div class="setting-group">
                <div class="conn-group-head">
                  <div class="conn-group-title"><span>执行、分支与派发覆盖</span></div>
                  <span style="font-size:12px;color:var(--ag-text-tertiary);">选择「跟随全局」将继承全局设置，蓝点代表当前项目有专属配置</span>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>AGENTS.md 项目规范</strong>
                    <span>${info.hasAgentsMd ? `已检测到规范文件（${info.agentsMdLines || 0} 行），开启开关后新建任务自动关联` : '当前项目根目录尚未创建 AGENTS.md'}</span>
                  </div>
                  ${
                    info.hasAgentsMd
                      ? `<label class="switch" title="新建任务自动关联 AGENTS.md"><input type="checkbox" data-pref-toggle="autoBindAgentsMd" ${p.autoBindAgentsMd !== false ? 'checked' : ''} /><span class="slider"></span></label>`
                      : `<button type="button" class="btn btn-outline btn-xs" id="btnSettingsInitAgentsMd">+ 创建规范模板</button>`
                  }
                </div>
                <div class="proj-override-grid">
                  <div class="proj-override-field ${d.defaultIsolation ? 'is-customized' : ''}">
                    <label for="projCfgIsolation"><span>代码目录策略</span>${d.defaultIsolation ? '<span class="proj-override-dot" title="已定制"></span>' : ''}</label>
                    <select id="projCfgIsolation" class="ag-select">
                      <option value="" ${!d.defaultIsolation ? 'selected' : ''}>跟随全局</option>
                      <option value="worktree" ${d.defaultIsolation === 'worktree' ? 'selected' : ''}>独立分支 (Git Worktree)</option>
                      <option value="direct" ${d.defaultIsolation === 'direct' ? 'selected' : ''}>原目录直接改（当前分支）</option>
                    </select>
                    <span class="proj-override-hint">决定任务与外部工单默认在独立分支还是当前分支修复</span>
                  </div>

                  <div class="proj-override-field ${d.defaultTrack ? 'is-customized' : ''}">
                    <label for="projCfgTrack"><span>默认执行方式</span>${d.defaultTrack ? '<span class="proj-override-dot" title="已定制"></span>' : ''}</label>
                    <select id="projCfgTrack" class="ag-select">
                      <option value="" ${!d.defaultTrack ? 'selected' : ''}>跟随全局</option>
                      <option value="fast" ${d.defaultTrack === 'fast' ? 'selected' : ''}>直接执行</option>
                      <option value="slow" ${d.defaultTrack === 'slow' ? 'selected' : ''}>先确认方案再编码</option>
                    </select>
                    <span class="proj-override-hint">复杂项目可设为先出方案、人工确认后再改代码</span>
                  </div>

                  <div class="proj-override-field ${d.defaultDispatchTarget ? 'is-customized' : ''}">
                    <label for="projCfgDispatchTarget"><span>派发会话位置</span>${d.defaultDispatchTarget ? '<span class="proj-override-dot" title="已定制"></span>' : ''}</label>
                    <select id="projCfgDispatchTarget" class="ag-select">
                      <option value="" ${!d.defaultDispatchTarget ? 'selected' : ''}>跟随全局</option>
                      <option value="project" ${d.defaultDispatchTarget === 'project' ? 'selected' : ''}>优先在对应项目中执行</option>
                      <option value="dispatcher" ${d.defaultDispatchTarget === 'dispatcher' ? 'selected' : ''}>使用后台独立空间</option>
                    </select>
                    <span class="proj-override-hint">控制该项目任务与定时派发的目标会话空间</span>
                  </div>

                  <div class="proj-override-field ${d.defaultConversationId ? 'is-customized' : ''}">
                    <label for="projCfgDefaultConv"><span>默认承接会话（可选）</span>${d.defaultConversationId ? '<span class="proj-override-dot" title="已定制"></span>' : ''}</label>
                    <select id="projCfgDefaultConv" class="ag-select">
                      <option value="" ${!d.defaultConversationId ? 'selected' : ''}>不指定（优先新建或按回退策略）</option>
                      ${targetSessions
                        .map(
                          (s) =>
                            `<option value="${esc(s.id)}" ${d.defaultConversationId === s.id ? 'selected' : ''}>${esc(s.title)}</option>`
                        )
                        .join('')}
                      ${hasCustomDefaultConv ? `<option value="${esc(d.defaultConversationId)}" selected>${esc(d.defaultConversationId)}</option>` : ''}
                    </select>
                    <span class="proj-override-hint">指定后，派单与定时任务直接以用户消息投递到此会话</span>
                  </div>

                  <div class="proj-override-field ${d.agentCompletePolicy ? 'is-customized' : ''}">
                    <label for="projCfgPolicy"><span>验收确认方式</span>${d.agentCompletePolicy ? '<span class="proj-override-dot" title="已定制"></span>' : ''}</label>
                    <select id="projCfgPolicy" class="ag-select">
                      <option value="" ${!d.agentCompletePolicy ? 'selected' : ''}>跟随全局</option>
                      <option value="ui_only" ${d.agentCompletePolicy === 'ui_only' ? 'selected' : ''}>仅看板手动点完成</option>
                      <option value="chat_confirmed" ${d.agentCompletePolicy === 'chat_confirmed' ? 'selected' : ''}>对话确认后完结</option>
                      <option value="auto_on_pass" ${d.agentCompletePolicy === 'auto_on_pass' ? 'selected' : ''}>检查通过后自动完结</option>
                    </select>
                    <span class="proj-override-hint">控制 AI 是否可在满足条件时自动完结任务</span>
                  </div>

                  <div class="proj-override-field ${d.allowAgentMergeWorktree !== '' ? 'is-customized' : ''}">
                    <label for="projCfgMerge"><span>完结时自动合并分支</span>${d.allowAgentMergeWorktree !== '' ? '<span class="proj-override-dot" title="已定制"></span>' : ''}</label>
                    <select id="projCfgMerge" class="ag-select">
                      <option value="" ${d.allowAgentMergeWorktree === '' ? 'selected' : ''}>跟随全局</option>
                      <option value="true" ${d.allowAgentMergeWorktree === 'true' ? 'selected' : ''}>允许自动合并</option>
                      <option value="false" ${d.allowAgentMergeWorktree === 'false' ? 'selected' : ''}>禁止自动合并</option>
                    </select>
                    <span class="proj-override-hint">仅对独立分支 (Worktree) 任务生效</span>
                  </div>
                </div>
              </div>

              <div class="setting-group">
                <div class="conn-group-head">
                  <div class="conn-group-title">
                    <span>自动检查命令</span>
                    <span class="conn-group-count">${d.qualityGates.length}</span>
                  </div>
                  <div style="display:flex;align-items:center;gap:6px;">
                    <button type="button" class="btn btn-xs btn-outline" data-add-preset-gate="test">+ npm test</button>
                    <button type="button" class="btn btn-xs btn-outline" id="btnAddProjectGate">+ 自定义命令</button>
                  </div>
                </div>
                ${
                  d.qualityGates.length === 0
                    ? `<div class="conn-empty-row">未配置自动检查命令。添加后，AI 提交执行报告时将自动实跑校验命令并记录通过结果。</div>`
                    : `<div class="proj-gate-list">
                         ${d.qualityGates
                           .map(
                             (g, idx) => `
                           <div class="proj-gate-item" data-gate-row-idx="${idx}">
                             <div class="proj-gate-top">
                               <label class="proj-gate-field">
                                 <span>名称</span>
                                 <input type="text" class="ag-input" data-gate-field="name" value="${esc(g.name)}" placeholder="例如：单元测试" />
                               </label>
                               <label class="proj-gate-field">
                                 <span>标识 ID</span>
                                 <input type="text" class="ag-input" data-gate-field="id" value="${esc(g.id)}" placeholder="unit-test" style="font-family:var(--ag-font-mono);font-size:12px;" />
                               </label>
                               <label class="proj-gate-field">
                                 <span>超时(秒)</span>
                                 <input type="number" class="ag-input" data-gate-field="timeoutSec" value="${Number(g.timeoutSec) || 120}" min="5" max="600" />
                               </label>
                               <div style="display:flex;align-items:center;gap:10px;height:31px;justify-content:flex-end;">
                                 <label style="display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--ag-text-secondary);cursor:pointer;white-space:nowrap;">
                                   <input type="checkbox" data-gate-field="required" ${g.required !== false ? 'checked' : ''} />
                                   <span>必过</span>
                                 </label>
                                 <button type="button" class="tag-mgr-del-btn" data-remove-gate-idx="${idx}" title="移除此检查项">✕</button>
                               </div>
                             </div>
                             <div class="proj-gate-bottom">
                               <label class="proj-gate-field">
                                 <span>执行命令</span>
                                 <input type="text" class="ag-input" data-gate-field="command" value="${esc(g.command)}" placeholder="例如：npm test" style="font-family:var(--ag-font-mono);font-size:12px;" />
                               </label>
                               <label class="proj-gate-field">
                                 <span>工作目录（可选）</span>
                                 <input type="text" class="ag-input" data-gate-field="cwd" aria-label="检查工作目录" value="${esc(g.cwd || '')}" placeholder="相对项目根目录，留空为根目录" />
                               </label>
                               <label class="proj-gate-field">
                                 <span>限定标签（可选）</span>
                                 <input type="text" class="ag-input" data-gate-field="whenTags" value="${esc(g.whenTags)}" placeholder="逗号分隔，留空全匹配" />
                               </label>
                             </div>
                           </div>
                         `
                           )
                           .join('')}
                       </div>`
                }
              </div>

              <div class="setting-group">
                <div class="conn-group-head">
                  <div class="conn-group-title"><span>严格验收要求</span></div>
                  <span style="font-size:12px;color:var(--ag-text-tertiary);">开启后，人工与 AI 验收都必须提供逐项检查证据</span>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>启用严格验收</strong>
                    <span>要求任务验收前必须通过指定的必过检查，并对每条验收清单提供对应证据</span>
                  </div>
                  <label class="switch">
                    <input type="checkbox" id="projCfgStrict" ${d.strict ? 'checked' : ''} />
                    <span class="slider"></span>
                  </label>
                </div>
                <div class="proj-strict-details ${d.strict ? '' : 'is-dimmed'}" id="projStrictDetailsWrap">
                  <div class="proj-override-grid" style="padding:0;">
                    <div class="proj-override-field">
                      <label for="projCfgRequired">必需检查 ID</label>
                      <input class="ag-input" id="projCfgRequired" style="height:32px;font-family:var(--ag-font-mono);font-size:12px;" placeholder="多个 ID 用逗号分隔，如 unit-test, lint" value="${esc(d.requiredGates)}" />
                      <span class="proj-override-hint">需对应上方「自动检查命令」中的标识 ID</span>
                    </div>
                    <div class="proj-override-field">
                      <label for="projCfgStrictTags">仅对指定标签生效（可选）</label>
                      <input class="ag-input" id="projCfgStrictTags" style="height:32px;font-size:12.5px;" placeholder="留空表示对项目全部任务生效" value="${esc(d.strictTags)}" />
                      <span class="proj-override-hint">多个标签用逗号分隔</span>
                    </div>
                  </div>
                  <div style="font-size:11.5px;color:var(--ag-text-tertiary);line-height:1.5;">
                    说明：AI 自主完结同样需要通过必需检查、验证最新代码版本并提供逐项证据；批准方案始终需要人工同意。
                  </div>
                </div>
              </div>

              <div class="proj-sticky-bar">
                <div>
                  ${
                    info.exists
                      ? `<button type="button" class="btn btn-outline btn-sm" id="btnResetProjectConfig">恢复跟随全局</button>`
                      : `<span style="font-size:12px;color:var(--ag-text-tertiary);">尚未生成项目专属 .taskboard.json</span>`
                  }
                </div>
                <div style="display:flex;align-items:center;gap:8px;">
                  <button type="button" class="btn btn-outline btn-sm" id="btnReloadProjectConfig">重新加载</button>
                  <button type="button" class="btn btn-primary btn-sm" id="btnSaveProjectConfig" ${info.parseError ? 'disabled' : ''}>保存项目规则</button>
                </div>
              </div>
            </div>
          `;
        } else if (state.settingsTab === 'connectors') {
          if (typeof renderConnectorsSettingsPane === 'function') {
            renderConnectorsSettingsPane(box);
          }
        }
      }
