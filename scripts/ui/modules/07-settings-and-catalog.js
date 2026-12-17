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
        return `<button type="button" class="override-badge" data-jump-settings-tab="review" title="当前项目 .taskboard.json 已覆盖此项">项目 .taskboard.json 已覆盖</button>`;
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

      const FALLBACK_DISPATCH_PROMPTS = {
        fast:
          '任务：{{taskId}} · {{title}}\n' +
          '项目：{{workspacePath}}{{specLine}}{{extraLine}}\n\n' +
          '请按以下步骤完成：\n' +
          '1. 认领任务并读取需求与验收清单：\n' +
          '   `{{claimCall}}`\n' +
          '2. 定位根因并修改代码\n' +
          '   - 如启用 Worktree，所有改动和测试都在 Worktree 内完成\n' +
          '3. 运行测试与检查，确认通过\n' +
          '4. 调用 `taskboard_submit_report` 提交结果\n' +
          '   - {{submitHint}}{{uiBlock}}',
        plan:
          '任务：{{taskId}} · {{title}}\n' +
          '项目：{{workspacePath}}{{specLine}}{{extraLine}}\n' +
          '阶段：仅输出方案（暂不改源码）\n\n' +
          '请按以下步骤完成：\n' +
          '1. 认领任务并读取需求与规范：\n' +
          '   `{{claimCall}}`\n' +
          '2. 只读调研源码与调用链，不要修改业务源码\n' +
          '3. 调用 `taskboard_submit_plan` 提交方案\n' +
          '   - 写清涉及文件、核心思路与验证命令\n' +
          '   - 等待人工确认后再开始编码',
        subagent:
          '任务：{{taskId}} · {{title}}\n' +
          '项目：{{workspacePath}}{{specLine}}{{extraLine}}\n' +
          '执行：调用 `invoke_subagent` 委派 `{{subagentName}}` 隔离处理\n\n' +
          '请让子代理按以下步骤完成：\n' +
          '1. 认领任务并读取需求与验收清单：\n' +
          '   `{{claimCall}}`\n' +
          '2. 定位根因并修改代码\n' +
          '   - 如启用 Worktree，所有改动和测试都在 Worktree 内完成\n' +
          '3. 运行测试与检查，确认通过\n' +
          '4. 调用 `taskboard_submit_report` 提交结果\n' +
          '   - {{submitHint}}{{uiBlock}}',
        triage:
          '项目：{{workspacePath}}\n' +
          '目标：只读分析以下 {{itemCount}} 条外部工单\n' +
          '限制：不改业务源码，不改动远端工单平台\n\n' +
          '{{itemList}}{{extraInstruction}}\n\n' +
          '请按以下步骤完成：\n' +
          '1. 逐条调用 `taskboard_triage_get(itemId)`\n' +
          '   - 读取完整描述、评论与本地截图（可用 `read_file` 查看）\n' +
          '2. 只读排查源码，定位根因与真实相对路径（禁止编造路径）\n' +
          '3. 逐条调用 `taskboard_triage_save_diagnosis` 保存结构化诊断\n' +
          '   - 写清分类、置信度、疑似文件、修复步骤与验证方式\n' +
          '4. 最后简要汇总根因、风险级别与建议处理顺序',
        codeReview:
          '任务：{{taskId}} · {{title}}\n' +
          '项目：{{workspacePath}}{{specLine}}\n' +
          '角色：独立只读代码复审（不修改业务源码）\n\n' +
          '请调用 `invoke_subagent` 委派 `code-reviewer` 完成：\n' +
          '1. 调用 `taskboard_get("{{taskId}}")` 阅读改动摘要与规范\n' +
          '2. 审阅实际 Git Diff\n' +
          '   - 检查越界改动、边界异常、项目规范与测试覆盖\n' +
          '3. 调用 `taskboard_submit_review` 提交复审结论',
      };

      const FALLBACK_DISPATCH_PLACEHOLDERS = [
        { key: '{{taskId}}', label: '任务编号', example: 'TASK-6' },
        { key: '{{title}}', label: '任务标题', example: '修复列表分页状态未重置' },
        { key: '{{workspacePath}}', label: '项目目录', example: '/path/to/project' },
        {
          key: '{{claimCall}}',
          label: '认领调用',
          example: 'taskboard_claim({ taskId: "TASK-6", workspacePath: "/path/to/project" })',
        },
        { key: '{{specLine}}', label: '规范独立行', example: '\n规范：AGENTS.md' },
        { key: '{{extraLine}}', label: '补充独立行', example: '' },
        {
          key: '{{submitHint}}',
          label: '提交方式提示',
          example: '普通任务可传 checkAll: true 一次性勾选已验证清单',
        },
        { key: '{{modelLabel}}', label: '配置模型', example: '自动模型' },
        { key: '{{subagentName}}', label: '子代理名', example: 'task-worker' },
        { key: '{{uiBlock}}', label: 'UI 验收指引', example: '' },
        { key: '{{itemCount}}', label: '工单数(工单分析)', example: '2' },
        { key: '{{itemList}}', label: '工单列表(工单分析)', example: '1. itemId=`ext-1` | #1001 | 示例缺陷' },
        { key: '{{extraInstruction}}', label: '附加约束(工单分析)', example: '' },
      ];

      function getDefaultDispatchPrompt(kind) {
        return (state.defaultDispatchPrompts && state.defaultDispatchPrompts[kind]) || FALLBACK_DISPATCH_PROMPTS[kind] || '';
      }

      function renderDispatchPromptPreviewText(rawTemplate) {
        const ws = state.selectedProject || state.projects?.[0]?.path || '/path/to/project';
        const sampleTask = state.tasks?.[0] || null;
        const taskId = sampleTask?.id || 'TASK-6';
        const title = sampleTask?.title || '修复列表分页状态未重置';
        const vars = {
          taskId,
          title,
          workspacePath: ws,
          specPath: 'AGENTS.md',
          specHint: '（关联项目规范：AGENTS.md）',
          specLine: '\n规范：AGENTS.md',
          claimCall: `taskboard_claim({ taskId: ${JSON.stringify(taskId)}, workspacePath: ${JSON.stringify(ws)} })`,
          modelLabel: formatModelDisplayClient(state.preferences?.defaultModelName, state.preferences?.defaultReasoningEffort),
          submitHint: '普通任务可传 checkAll: true 一次性勾选已验证清单',
          subagentName: 'task-worker',
          extraContext: '',
          extraLine: '',
          uiBlock: '',
          itemCount: '2',
          itemList: '1. itemId=`ext-101` | 远端编号 #1001 | 标题：聊天页发送消息后计数未及时刷新\n2. itemId=`ext-102` | 远端编号 #1002 | 标题：列表切页后未回到顶部',
          extraInstruction: '',
        };
        return String(rawTemplate || '')
          .replace(/\{\{(\w+)\}\}/g, (match, k) => (Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k] ?? '') : match))
          .replace(/\n{3,}/g, '\n\n')
          .trim();
      }

      function formatModelDisplayClient(modelName, effort) {
        const name = String(modelName || '').trim();
        const eff = String(effort || 'auto').trim();
        const base = name ? (state.models || []).find((m) => m.id === name)?.label || name : '自动模型';
        return eff && eff !== 'auto' ? `${base} · ${eff}` : base;
      }

      function getPromptMissingGuard(kind, text) {
        const raw = String(text || '');
        if (kind === 'triage') {
          if (!/taskboard_triage_save_diagnosis/.test(raw)) {
            return '模板中未检测到 <code>taskboard_triage_save_diagnosis</code>，可能导致 AI 分析结果未写回工单。';
          }
          return '';
        }
        if (kind === 'codeReview') {
          if (!/taskboard_submit_review/.test(raw)) {
            return '模板中未检测到 <code>taskboard_submit_review</code>，可能导致复审结论未提交回看板。';
          }
          return '';
        }
        if (!/\{\{claimCall\}\}|taskboard_claim/.test(raw)) {
          return '模板中未检测到 <code>{{claimCall}}</code> 或 <code>taskboard_claim</code>，可能导致 AI 未先认领任务。';
        }
        return '';
      }

      function countCustomizedPrompts(prefs) {
        const p = prefs || {};
        return [
          'dispatchPromptFast',
          'dispatchPromptPlan',
          'dispatchPromptSubagent',
          'dispatchPromptTriage',
          'dispatchPromptCodeReview',
          'uiVerificationPrompt',
        ].filter((k) => Boolean(String(p[k] || '').trim())).length;
      }

      function countProjectOverrideItems(ov) {
        if (!ov || typeof ov !== 'object') return 0;
        let cnt = 0;
        const keys = [
          'defaultModelName',
          'defaultReasoningEffort',
          'defaultTrack',
          'defaultIsolation',
          'branchPreset',
          'branchPrefix',
          'defaultDispatchTarget',
          'defaultConversationId',
          'projectSessionStrategy',
          'projectGlobalFallback',
          'dispatchExecutionMode',
          'agentCompletePolicy',
          'autoCodeReviewMode',
        ];
        for (const k of keys) if (ov[k]) cnt++;
        if (typeof ov.allowAgentMergeWorktree === 'boolean') cnt++;
        if (typeof ov.enableAutoCodeReview === 'boolean') cnt++;
        for (const sc of ['bugfix', 'feature']) {
          const r = ov.scenarios?.[sc] || {};
          if (r.isolationMode) cnt++;
          if (r.track) cnt++;
          if (r.branchPrefix) cnt++;
          if (r.modelName) cnt++;
        }
        return cnt;
      }

      function resolveSettingsScope() {
        const cur = state.settingsScope || '__GLOBAL__';
        if (cur === '__GLOBAL__') return '__GLOBAL__';
        if ((state.projects || []).some((pr) => pr.path === cur)) return cur;
        return '__GLOBAL__';
      }

      function renderSettingsScopeBarHtml(title, subtitle) {
        const scope = resolveSettingsScope();
        const isProj = scope !== '__GLOBAL__';
        const ov = isProj ? getProjectLocalPrefs(scope) : null;
        const ovCnt = isProj ? countProjectOverrideItems(ov) : 0;
        const projects = state.projects || [];
        return `
          <div class="section-header" style="margin-bottom:0;flex-wrap:wrap;gap:12px;">
            <div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <h2 style="margin-bottom:0;">${esc(title)}</h2>
                <span class="triage-row-tag" style="${isProj && ovCnt > 0 ? 'background:var(--ag-accent-subtle);color:var(--ag-accent);' : ''}">
                  ${isProj ? (ovCnt > 0 ? `项目专属 · 已定制 ${ovCnt} 项` : '项目专属 · 跟随全局') : '全局默认'}
                </span>
              </div>
              <p style="margin-top:4px;">${esc(subtitle)}</p>
            </div>
            <div class="settings-scope-actions">
              ${
                isProj && ovCnt > 0
                  ? `<button type="button" class="btn btn-outline btn-xs" id="btnResetScopedProjectPrefs" data-scope-ws="${esc(scope)}">恢复跟随全局</button>`
                  : ''
              }
              <select id="settingsScopeSelect" class="ag-select" style="height:34px;min-width:195px;background-color:var(--tb-control-bg);">
                <option value="__GLOBAL__" ${!isProj ? 'selected' : ''}>全局默认（所有项目）</option>
                ${
                  projects.length > 0
                    ? `<optgroup label="按项目单独配置（存本机库）">
                        ${projects
                          .map((proj) => {
                            const c = countProjectOverrideItems(getProjectLocalPrefs(proj.path));
                            return `<option value="${esc(proj.path)}" ${scope === proj.path ? 'selected' : ''}>项目：${esc(proj.name)}${c > 0 ? `（定制 ${c}）` : ''}</option>`;
                          })
                          .join('')}
                      </optgroup>`
                    : ''
                }
              </select>
            </div>
          </div>
        `;
      }

      function renderScenarioOverrideSectionHtml(scope, globalPrefs, projOv) {
        const isProj = scope !== '__GLOBAL__';
        const scenarios = isProj ? projOv?.scenarios || {} : globalPrefs?.scenarios || {};
        const inheritLabel = isProj ? '跟随项目/全局默认' : '跟随上方默认';
        const cards = [
          {
            key: 'bugfix',
            title: '缺陷修复 / 外部工单',
            desc: '从「工单」转入、或带「缺陷修复」标签/Bug 模板的任务',
            prefixPlaceholder: '如 fix',
          },
          {
            key: 'feature',
            title: '新功能 / 常规开发',
            desc: '新建功能卡或常规研发任务',
            prefixPlaceholder: '如 feat',
          },
        ];
        const models = state.modelCatalog?.models || [];
        return `
          <div class="setting-group">
            <div class="conn-group-head">
              <div class="conn-group-title"><span>按任务场景覆盖（修 Bug vs 新功能）</span></div>
              <span style="font-size:12px;color:var(--ag-text-tertiary);">${
                isProj
                  ? '优先级：单卡手动选择 > 当前项目场景 > 全局场景 > 项目/全局默认（存本机，不污染项目 Git）'
                  : '可为所有项目设默认场景规则，也可在右上角切到具体项目单独覆盖'
              }</span>
            </div>
            <div class="scenario-override-grid">
              ${cards
                .map((c) => {
                  const r = scenarios[c.key] || {};
                  const hasAny = Boolean(r.isolationMode || r.track || r.branchPrefix || r.modelName);
                  return `
                    <div class="scenario-card ${hasAny ? 'is-customized' : ''}">
                      <div class="scenario-card-head">
                        <div>
                          <strong>${esc(c.title)}${hasAny ? '<span class="proj-override-dot" title="已定制"></span>' : ''}</strong>
                          <p>${esc(c.desc)}</p>
                        </div>
                      </div>
                      <div class="scenario-fields">
                        <div class="scenario-field">
                          <label>分支隔离${r.isolationMode ? '<span class="proj-override-dot"></span>' : ''}</label>
                          <select class="ag-select" data-scenario-select="${c.key}.isolationMode" data-scenario-scope="${esc(scope)}">
                            <option value="" ${!r.isolationMode ? 'selected' : ''}>${inheritLabel}</option>
                            <option value="worktree" ${r.isolationMode === 'worktree' ? 'selected' : ''}>开启独立分支</option>
                            <option value="direct" ${r.isolationMode === 'direct' ? 'selected' : ''}>原目录直接改</option>
                          </select>
                        </div>
                        <div class="scenario-field">
                          <label>执行方式${r.track ? '<span class="proj-override-dot"></span>' : ''}</label>
                          <select class="ag-select" data-scenario-select="${c.key}.track" data-scenario-scope="${esc(scope)}">
                            <option value="" ${!r.track ? 'selected' : ''}>${inheritLabel}</option>
                            <option value="fast" ${r.track === 'fast' ? 'selected' : ''}>直接执行</option>
                            <option value="slow" ${r.track === 'slow' ? 'selected' : ''}>先确认方案</option>
                          </select>
                        </div>
                        <div class="scenario-field">
                          <label>默认模型${r.modelName ? '<span class="proj-override-dot"></span>' : ''}</label>
                          <select class="ag-select" data-scenario-select="${c.key}.modelSelect" data-scenario-scope="${esc(scope)}">
                            <option value="" ${!r.modelName ? 'selected' : ''}>${inheritLabel}</option>
                            ${models
                              .map(
                                (m) =>
                                  `<option value="${esc(m.id)}" ${r.modelName === m.id ? 'selected' : ''}>${esc(m.label)}</option>`
                              )
                              .join('')}
                            ${
                              r.modelName && !models.some((m) => m.id === r.modelName)
                                ? `<option value="${esc(r.modelName)}" selected>${esc(r.modelName)}</option>`
                                : ''
                            }
                          </select>
                        </div>
                        <div class="scenario-field">
                          <label>分支前缀${r.branchPrefix ? '<span class="proj-override-dot"></span>' : ''}</label>
                          <input
                            type="text"
                            class="ag-input"
                            maxlength="24"
                            data-scenario-input="${c.key}.branchPrefix"
                            data-scenario-scope="${esc(scope)}"
                            value="${esc(r.branchPrefix || '')}"
                            placeholder="${c.prefixPlaceholder}（留空跟随默认）"
                            style="font-family:var(--ag-font-mono);"
                          />
                        </div>
                      </div>
                    </div>
                  `;
                })
                .join('')}
            </div>
          </div>
        `;
      }

      function renderSettingsPane() {
        const legacyAliases = { execution: 'develop', automation: 'dispatch', project: 'review' };
        if (legacyAliases[state.settingsTab]) {
          state.settingsTab = legacyAliases[state.settingsTab];
        }
        const validTabs = new Set(['general', 'dispatch', 'develop', 'bugfix', 'review', 'prompts', 'connectors']);
        if (!validTabs.has(state.settingsTab)) {
          state.settingsTab = 'general';
        }

        document.querySelectorAll('#settingsNav button[data-tab]').forEach((b) => {
          b.classList.toggle('active', b.dataset.tab === state.settingsTab);
        });

        const p = state.preferences;
        const promptBadgeEl = document.getElementById('settingsNavPromptBadge');
        if (promptBadgeEl) {
          const customPromptCnt = countCustomizedPrompts(p);
          promptBadgeEl.classList.toggle('hidden', customPromptCnt === 0);
          if (customPromptCnt > 0) promptBadgeEl.textContent = `定制 ${customPromptCnt}`;
        }
        const box = document.getElementById('settingsContent');

        if (state.settingsTab === 'general') {
          const upd = state.updateStatus || {};
          const curVer = upd.currentVersion ? `v${upd.currentVersion}` : 'v0.29.1';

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

              <details class="maint-fold" id="settingsMaintFold" ${state.maintFoldOpen ? 'open' : ''}>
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
                    <div class="setting-label">
                      <strong>数据备份</strong>
                      <span class="mono" style="font-size:11px;word-break:break-all;">${esc(state.backupsDir || (state.dataDir ? `${state.dataDir}/backups` : 'plugin_data/taskboard/backups'))}</span>
                    </div>
                    <div style="display:flex;gap:8px;flex-wrap:wrap;">
                      <button type="button" class="btn btn-outline btn-xs" id="btnExportBackup">导出 JSON</button>
                      <button type="button" class="btn btn-outline btn-xs" id="btnRevealBackupDir">打开目录</button>
                      <input type="file" id="importFileInput" accept=".json" class="hidden" />
                      <button type="button" class="btn btn-outline btn-xs" id="btnTriggerImport">从文件恢复…</button>
                    </div>
                  </div>
                  ${
                    Array.isArray(state.savedBackups) && state.savedBackups.length > 0
                      ? `<div style="padding:8px 16px 12px;border-bottom:1px solid var(--ag-border-subtle);display:flex;flex-direction:column;gap:6px;">
                          <div style="font-size:11.5px;color:var(--ag-text-tertiary);">本地已保存的备份（点击即可预览并恢复）</div>
                          ${state.savedBackups
                            .slice(0, 5)
                            .map((bk) => {
                              const kb = Math.max(1, Math.round(Number(bk.bytes || 0) / 1024));
                              const isLatest = state.lastBackupPath && state.lastBackupPath === bk.path;
                              return `
                                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;border-radius:7px;border:1px solid ${isLatest ? 'var(--ag-accent)' : 'var(--ag-border-subtle)'};background:var(--ag-bg-primary);font-size:12px;">
                                  <div style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(bk.path)}">
                                    <span class="mono">${esc(bk.fileName)}</span>
                                    <span style="color:var(--ag-text-tertiary);margin-left:6px;">${kb} KB</span>
                                  </div>
                                  <div style="display:flex;gap:6px;flex-shrink:0;">
                                    <button type="button" class="btn btn-ghost btn-xs" data-backup-copy="${esc(bk.path)}">复制路径</button>
                                    <button type="button" class="btn btn-ghost btn-xs" data-backup-reveal="${esc(bk.path)}">定位</button>
                                    <button type="button" class="btn btn-outline btn-xs" data-backup-restore="${esc(bk.path)}">恢复</button>
                                  </div>
                                </div>
                              `;
                            })
                            .join('')}
                        </div>`
                      : ''
                  }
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
        } else if (state.settingsTab === 'dispatch') {
          const scope = resolveSettingsScope();
          const isProj = scope !== '__GLOBAL__';
          const ov = isProj ? getProjectLocalPrefs(scope) : {};
          const rh = state.runtimeHealth || {};
          const agentApiOk = Boolean(rh.agentApi?.available);
          const sidecarOk = Boolean(rh.dispatcher?.active || rh.sidecar?.active);
          const gTargetLabel = p.defaultDispatchTarget === 'dispatcher' ? '后台独立空间' : '对应项目中执行';
          const gStratMap = { new: '新建会话', ask: '每次弹窗选择', reuse_recent: '复用最近会话' };
          const gExecLabel = p.dispatchExecutionMode === 'subagent_on_reuse' ? '复用时委派子代理' : '主代理直接执行';
          const projMeta = isProj ? (state.projects || []).find((pr) => pr.path === scope) : null;
          const projSessions = projMeta?.recentSessions || [];
          const pinnedConv = ov.defaultConversationId || '';
          const hasCustomPinnedConv = pinnedConv && !projSessions.some((s) => s.id === pinnedConv);
          const effTargetVal = isProj ? ov.defaultDispatchTarget || p.defaultDispatchTarget : p.defaultDispatchTarget;

          box.innerHTML = `
            <div class="conn-page">
              ${renderSettingsScopeBarHtml(
                '派发与会话',
                isProj
                  ? '定制所选项目的派发位置、会话选择方式与承接会话（存本机库，不修改项目仓库）。'
                  : '控制任务和外部工单默认发往哪里、如何新建或复用会话；右上角可按项目单独定制。'
              )}

              <div class="setting-group">
                <div class="conn-group-head">
                  <div class="conn-group-title"><span>会话路由</span></div>
                  <span style="font-size:12px;color:var(--ag-text-tertiary);">${isProj ? '选「跟随全局」将继承全局默认值' : '新建任务与外部工单派发时遵循'}</span>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>默认派发位置 ${isProj ? (ov.defaultDispatchTarget ? '<span class="proj-override-dot" title="已定制"></span>' : '') : renderOverridePillHtml('defaultDispatchTarget')}</strong>
                    <span>决定执行任务时，默认发往目标项目还是后台独立空间</span>
                  </div>
                  ${
                    isProj
                      ? `<select class="ag-select" data-proj-pref-select="defaultDispatchTarget" data-scope-ws="${esc(scope)}" style="height:34px;min-width:190px;">
                          <option value="" ${!ov.defaultDispatchTarget ? 'selected' : ''}>跟随全局（${gTargetLabel}）</option>
                          <option value="project" ${ov.defaultDispatchTarget === 'project' ? 'selected' : ''}>对应项目中执行</option>
                          <option value="dispatcher" ${ov.defaultDispatchTarget === 'dispatcher' ? 'selected' : ''}>后台独立空间</option>
                        </select>`
                      : `<select class="ag-select" data-pref-select="defaultDispatchTarget" style="height:34px;min-width:190px;">
                          <option value="project" ${(p.defaultDispatchTarget || 'project') === 'project' ? 'selected' : ''}>对应项目中执行</option>
                          <option value="dispatcher" ${p.defaultDispatchTarget === 'dispatcher' ? 'selected' : ''}>后台独立空间</option>
                        </select>`
                  }
                </div>
                <div class="setting-row" style="${effTargetVal === 'dispatcher' ? 'opacity:0.58;' : ''}">
                  <div class="setting-label">
                    <strong>项目内会话方式${isProj && ov.projectSessionStrategy ? ' <span class="proj-override-dot" title="已定制"></span>' : ''}</strong>
                    <span>新建会话、每次弹窗选择（新建或选已有活跃会话）或自动复用最近会话</span>
                  </div>
                  ${
                    isProj
                      ? `<select class="ag-select" data-proj-pref-select="projectSessionStrategy" data-scope-ws="${esc(scope)}" style="height:34px;min-width:190px;">
                          <option value="" ${!ov.projectSessionStrategy ? 'selected' : ''}>跟随全局（${gStratMap[p.projectSessionStrategy || 'new'] || '新建会话'}）</option>
                          <option value="new" ${ov.projectSessionStrategy === 'new' ? 'selected' : ''}>新建会话</option>
                          <option value="ask" ${ov.projectSessionStrategy === 'ask' ? 'selected' : ''}>每次弹窗选择</option>
                          <option value="reuse_recent" ${ov.projectSessionStrategy === 'reuse_recent' ? 'selected' : ''}>复用最近会话</option>
                        </select>`
                      : `<select class="ag-select" data-pref-select="projectSessionStrategy" style="height:34px;min-width:190px;">
                          <option value="new" ${(p.projectSessionStrategy || 'new') === 'new' ? 'selected' : ''}>新建会话</option>
                          <option value="ask" ${p.projectSessionStrategy === 'ask' ? 'selected' : ''}>每次弹窗选择</option>
                          <option value="reuse_recent" ${p.projectSessionStrategy === 'reuse_recent' ? 'selected' : ''}>复用最近会话</option>
                        </select>`
                  }
                </div>
                ${
                  isProj
                    ? `<div class="setting-row" style="${effTargetVal === 'dispatcher' ? 'opacity:0.58;' : ''}">
                        <div class="setting-label">
                          <strong>固定承接会话（可选）${pinnedConv ? ' <span class="proj-override-dot" title="已定制"></span>' : ''}</strong>
                          <span>指定后，该项目的派单与定时任务将直接以用户消息发到此会话</span>
                        </div>
                        <select class="ag-select" data-proj-pref-select="defaultConversationId" data-scope-ws="${esc(scope)}" style="height:34px;min-width:190px;max-width:260px;">
                          <option value="" ${!pinnedConv ? 'selected' : ''}>不固定（按上方方式）</option>
                          ${projSessions
                            .map((s) => `<option value="${esc(s.id)}" ${pinnedConv === s.id ? 'selected' : ''}>${esc(s.title)}</option>`)
                            .join('')}
                          ${hasCustomPinnedConv ? `<option value="${esc(pinnedConv)}" selected>${esc(pinnedConv.slice(0, 12))}</option>` : ''}
                        </select>
                      </div>`
                    : `<div class="setting-row" style="${effTargetVal === 'dispatcher' ? 'opacity:0.58;' : ''}">
                        <div class="setting-label">
                          <strong>无法直接新建项目会话时的回退</strong>
                          <span>当环境不支持跨项目直建会话时的兜底策略</span>
                        </div>
                        <select class="ag-select" data-pref-select="projectGlobalFallback" style="height:34px;min-width:190px;">
                          <option value="ask" ${(p.projectGlobalFallback || 'ask') === 'ask' ? 'selected' : ''}>弹窗选择会话</option>
                          <option value="reuse_recent" ${p.projectGlobalFallback === 'reuse_recent' ? 'selected' : ''}>复用最近会话</option>
                          <option value="dispatcher" ${p.projectGlobalFallback === 'dispatcher' ? 'selected' : ''}>改用后台空间</option>
                        </select>
                      </div>`
                }
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>派发执行方式${isProj && ov.dispatchExecutionMode ? ' <span class="proj-override-dot" title="已定制"></span>' : ''}</strong>
                    <span>默认由目标会话主代理直接执行，并通过 agentapi --model 精确应用任务所选模型与思考强度</span>
                  </div>
                  ${
                    isProj
                      ? `<select class="ag-select" data-proj-pref-select="dispatchExecutionMode" data-scope-ws="${esc(scope)}" style="height:34px;min-width:190px;">
                          <option value="" ${!ov.dispatchExecutionMode ? 'selected' : ''}>跟随全局（${gExecLabel}）</option>
                          <option value="direct" ${ov.dispatchExecutionMode === 'direct' ? 'selected' : ''}>主代理直接执行</option>
                          <option value="subagent_on_reuse" ${ov.dispatchExecutionMode === 'subagent_on_reuse' ? 'selected' : ''}>复用时委派子代理</option>
                        </select>`
                      : `<select class="ag-select" data-pref-select="dispatchExecutionMode" style="height:34px;min-width:190px;">
                          <option value="direct" ${(p.dispatchExecutionMode || 'direct') === 'direct' ? 'selected' : ''}>主代理直接执行</option>
                          <option value="subagent_on_reuse" ${p.dispatchExecutionMode === 'subagent_on_reuse' ? 'selected' : ''}>复用时委派子代理</option>
                        </select>`
                  }
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>派发消息模板</strong>
                    <span>自定义发给 AI 的整段提示词、查看实时预览或一键恢复默认</span>
                  </div>
                  <button type="button" class="btn btn-outline btn-xs" data-jump-settings-tab="prompts">前往「派发提示词」 →</button>
                </div>
              </div>

              ${
                !isProj
                  ? `<details class="maint-fold">
                <summary>
                  <span>运行状态与实验项</span>
                  <span>展开</span>
                </summary>
                <div class="maint-fold-body">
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
                  <div class="setting-row">
                    <div class="runtime-health-strip">
                      <span class="runtime-health-pill"><span class="conn-health-dot" style="margin-top:0;"></span>数据库：${rh.sqliteEngine === 'node:sqlite' ? 'node:sqlite' : 'SQLite CLI'}</span>
                      <span class="runtime-health-pill"><span class="conn-health-dot ${sidecarOk ? '' : 'is-disabled'}" style="margin-top:0;"></span>后台服务：${sidecarOk ? '运行中' : '未连接'}</span>
                      <span class="runtime-health-pill"><span class="conn-health-dot ${agentApiOk ? '' : 'is-disabled'}" style="margin-top:0;"></span>agentapi：${agentApiOk ? '已就绪' : '未检测到'}</span>
                    </div>
                    <button type="button" class="btn btn-outline btn-xs" id="btnRefreshRuntimeHealth">刷新状态</button>
                  </div>
                </div>
              </details>`
                  : ''
              }
            </div>
          `;
        } else if (state.settingsTab === 'develop') {
          const scope = resolveSettingsScope();
          const isProj = scope !== '__GLOBAL__';
          if (isProj && state.projectConfigInfo?.workspacePath !== scope) {
            state.projectConfigWorkspace = scope;
            ensureProjectConfigLoaded(true).then(() => {
              if (state.view === 'settings' && state.settingsTab === 'develop') renderSettingsPane();
            });
          }
          const ov = isProj ? getProjectLocalPrefs(scope) : {};
          const defModelVal = isProj ? ov.defaultModelName || '' : getDefaultModelSelectValue();
          const effModelForEffort = isProj
            ? ov.defaultModelName === 'auto'
              ? 'auto'
              : ov.defaultModelName || getDefaultModelSelectValue()
            : defModelVal;
          const defEffortVal = isProj ? ov.defaultReasoningEffort || '' : p.defaultReasoningEffort || 'auto';
          const effBranchPreset = isProj ? ov.branchPreset || p.branchPreset || 'task/slug-id' : p.branchPreset || 'task/slug-id';
          const effBranchPrefix = isProj ? ov.branchPrefix || p.branchPrefix || 'feat' : p.branchPrefix || 'feat';
          const usesCustomPrefix = String(effBranchPreset).startsWith('prefix/');
          const sampleBranch = formatBranchPreviewSample(effBranchPreset, effBranchPrefix);
          const models = state.modelCatalog?.models || [];
          const globalModelLabel =
            (p.defaultModelName && (models.find((m) => m.id === p.defaultModelName)?.label || p.defaultModelName)) || '自动';
          const globalTrackLabel = p.defaultTrack === 'slow' ? '先确认方案' : '直接执行';
          const globalIsoLabel = p.defaultIsolation === 'direct' ? '原目录直接改' : '开启独立分支';
          const info = isProj && state.projectConfigInfo?.workspacePath === scope ? state.projectConfigInfo : null;

          box.innerHTML = `
            <div class="conn-page">
              ${renderSettingsScopeBarHtml(
                '功能开发',
                isProj
                  ? '配置所选项目新功能与常规研发的默认模型、执行方式与分支策略（存本机库，不修改项目仓库）。'
                  : '配置新功能与常规研发的默认模型和分支策略；右上角可切换到单个项目单独定制。'
              )}

              <div class="setting-group">
                <div class="conn-group-head">
                  <div class="conn-group-title"><span>模型与执行方式</span></div>
                  <span style="font-size:12px;color:var(--ag-text-tertiary);">同时作为「缺陷修复」未单独覆写时的默认基线</span>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>默认模型${isProj && ov.defaultModelName ? ' <span class="proj-override-dot" title="已定制"></span>' : ''}</strong>
                  </div>
                  ${
                    isProj
                      ? `<select class="ag-select" id="prefDefaultModel" data-proj-pref-select="defaultModelSelect" data-scope-ws="${esc(scope)}" style="min-width:190px;height:34px;">
                          <option value="" ${!ov.defaultModelName ? 'selected' : ''}>跟随全局（${esc(globalModelLabel)}）</option>
                          <option value="auto" ${ov.defaultModelName === 'auto' ? 'selected' : ''}>自动</option>
                          ${models
                            .map((m) => `<option value="${esc(m.id)}" ${ov.defaultModelName === m.id ? 'selected' : ''}>${esc(m.label)}</option>`)
                            .join('')}
                          ${
                            ov.defaultModelName && ov.defaultModelName !== 'auto' && !models.some((m) => m.id === ov.defaultModelName)
                              ? `<option value="${esc(ov.defaultModelName)}" selected>${esc(ov.defaultModelName)}</option>`
                              : ''
                          }
                        </select>`
                      : `<select class="ag-select" id="prefDefaultModel" data-pref-select="defaultModelSelect" style="min-width:190px;height:34px;">
                          ${buildModelSelectOptionsHtml(defModelVal)}
                        </select>`
                  }
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>思考强度${isProj && ov.defaultReasoningEffort ? ' <span class="proj-override-dot" title="已定制"></span>' : ''}</strong>
                  </div>
                  ${
                    isProj
                      ? `<select class="ag-select" id="prefDefaultEffort" data-proj-pref-select="defaultReasoningEffort" data-scope-ws="${esc(scope)}" style="min-width:190px;height:34px;">
                          <option value="" ${!ov.defaultReasoningEffort ? 'selected' : ''}>跟随全局</option>
                          ${buildEffortSelectOptionsHtml(effModelForEffort, defEffortVal || 'auto').replace(/ selected/g, (m) => (ov.defaultReasoningEffort ? m : ''))}
                        </select>`
                      : `<select class="ag-select" id="prefDefaultEffort" data-pref-select="defaultReasoningEffort" style="min-width:190px;height:34px;">
                          ${buildEffortSelectOptionsHtml(defModelVal, defEffortVal)}
                        </select>`
                  }
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>默认执行方式 ${isProj ? (ov.defaultTrack ? '<span class="proj-override-dot" title="已定制"></span>' : '') : renderOverridePillHtml('defaultTrack')}</strong>
                    <span>复杂需求可选先出方案，人工确认后再改代码</span>
                  </div>
                  ${
                    isProj
                      ? `<select class="ag-select" data-proj-pref-select="defaultTrack" data-scope-ws="${esc(scope)}" style="min-width:190px;height:34px;">
                          <option value="" ${!ov.defaultTrack ? 'selected' : ''}>跟随全局（${globalTrackLabel}）</option>
                          <option value="fast" ${ov.defaultTrack === 'fast' ? 'selected' : ''}>直接执行</option>
                          <option value="slow" ${ov.defaultTrack === 'slow' ? 'selected' : ''}>先确认方案</option>
                        </select>`
                      : `<select class="ag-select" data-pref-select="defaultTrack" style="min-width:190px;height:34px;">
                          <option value="fast" ${p.defaultTrack === 'fast' ? 'selected' : ''}>直接执行</option>
                          <option value="slow" ${p.defaultTrack === 'slow' ? 'selected' : ''}>先确认方案</option>
                        </select>`
                  }
                </div>
              </div>

              <div class="setting-group">
                <div class="conn-group-head">
                  <div class="conn-group-title"><span>分支与项目规范</span></div>
                  <span style="font-size:12px;color:var(--ag-text-tertiary);">需要修 Bug 走不同分支策略时，请在左侧切到「缺陷修复」</span>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>独立分支隔离 (Git Worktree) ${isProj ? (ov.defaultIsolation ? '<span class="proj-override-dot" title="已定制"></span>' : '') : renderOverridePillHtml('defaultIsolation')}</strong>
                    <span>新功能开发推荐开启独立分支，并行互不干扰</span>
                  </div>
                  ${
                    isProj
                      ? `<select class="ag-select" data-proj-pref-select="defaultIsolation" data-scope-ws="${esc(scope)}" style="min-width:190px;height:34px;">
                          <option value="" ${!ov.defaultIsolation ? 'selected' : ''}>跟随全局（${globalIsoLabel}）</option>
                          <option value="worktree" ${ov.defaultIsolation === 'worktree' ? 'selected' : ''}>开启独立分支</option>
                          <option value="direct" ${ov.defaultIsolation === 'direct' ? 'selected' : ''}>原目录直接改</option>
                        </select>`
                      : `<select class="ag-select" data-pref-select="defaultIsolation" style="min-width:190px;height:34px;">
                          <option value="worktree" ${p.defaultIsolation === 'worktree' ? 'selected' : ''}>开启独立分支</option>
                          <option value="direct" ${p.defaultIsolation === 'direct' ? 'selected' : ''}>原目录直接改</option>
                        </select>`
                  }
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>分支命名${isProj && ov.branchPreset ? ' <span class="proj-override-dot" title="已定制"></span>' : ''}</strong>
                    <div class="branch-preview-chip" id="branchFormatPreviewChip">${esc(sampleBranch)}</div>
                  </div>
                  ${
                    isProj
                      ? `<select class="ag-select" id="prefBranchPreset" data-proj-pref-select="branchPreset" data-scope-ws="${esc(scope)}" style="min-width:190px;height:34px;">
                          <option value="" ${!ov.branchPreset ? 'selected' : ''}>跟随全局</option>
                          <option value="task/slug-id" ${ov.branchPreset === 'task/slug-id' ? 'selected' : ''}>task/标题-编号</option>
                          <option value="task/id" ${ov.branchPreset === 'task/id' ? 'selected' : ''}>task/编号</option>
                          <option value="prefix/slug-id" ${ov.branchPreset === 'prefix/slug-id' ? 'selected' : ''}>前缀/标题-编号</option>
                          <option value="prefix/id" ${ov.branchPreset === 'prefix/id' ? 'selected' : ''}>前缀/编号</option>
                        </select>`
                      : `<select class="ag-select" id="prefBranchPreset" data-pref-select="branchPreset" style="min-width:190px;height:34px;">
                          <option value="task/slug-id" ${p.branchPreset === 'task/slug-id' ? 'selected' : ''}>task/标题-编号</option>
                          <option value="task/id" ${p.branchPreset === 'task/id' ? 'selected' : ''}>task/编号</option>
                          <option value="prefix/slug-id" ${p.branchPreset === 'prefix/slug-id' ? 'selected' : ''}>前缀/标题-编号</option>
                          <option value="prefix/id" ${p.branchPreset === 'prefix/id' ? 'selected' : ''}>前缀/编号</option>
                        </select>`
                  }
                </div>
                <div class="setting-row" style="${usesCustomPrefix ? '' : 'opacity:0.65;'}">
                  <div class="setting-label">
                    <strong>分支前缀${isProj && ov.branchPrefix ? ' <span class="proj-override-dot" title="已定制"></span>' : ''}</strong>
                  </div>
                  <div style="display:flex;align-items:center;gap:8px;">
                    <input
                      id="prefBranchPrefixInput"
                      type="text"
                      class="ag-input"
                      maxlength="24"
                      value="${esc(isProj ? ov.branchPrefix || '' : p.branchPrefix || 'feat')}"
                      placeholder="${esc(isProj ? `跟随全局 (${p.branchPrefix || 'feat'})` : 'feat')}"
                      style="width:130px;height:33px;font-family:var(--ag-font-mono);"
                    />
                    <button type="button" class="btn btn-outline btn-xs" id="${isProj ? 'btnSaveScopedBranchPrefix' : 'btnSaveBranchPrefix'}" data-scope-ws="${esc(scope)}">保存</button>
                  </div>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>AGENTS.md 项目规范</strong>
                    <span>${
                      isProj && info
                        ? info.hasAgentsMd
                          ? `已检测到规范文件（${info.agentsMdLines || 0} 行），新建任务自动关联`
                          : '当前项目根目录尚未创建 AGENTS.md'
                        : '新建任务时自动关联项目根目录的 AGENTS.md'
                    }</span>
                  </div>
                  ${
                    isProj && info && !info.hasAgentsMd
                      ? `<button type="button" class="btn btn-outline btn-xs" id="btnSettingsInitAgentsMd">+ 创建规范模板</button>`
                      : `<label class="switch"><input type="checkbox" data-pref-toggle="autoBindAgentsMd" ${p.autoBindAgentsMd !== false ? 'checked' : ''} /><span class="slider"></span></label>`
                  }
                </div>
              </div>
            </div>
          `;
        } else if (state.settingsTab === 'bugfix') {
          const scope = resolveSettingsScope();
          const isProj = scope !== '__GLOBAL__';
          const ov = isProj ? getProjectLocalPrefs(scope) : {};
          const r = (isProj ? ov.scenarios?.bugfix : p.scenarios?.bugfix) || {};
          const models = state.modelCatalog?.models || [];
          const inheritText = isProj ? '跟随「功能开发」' : '跟随「功能开发」默认';

          box.innerHTML = `
            <div class="conn-page">
              ${renderSettingsScopeBarHtml(
                '缺陷修复',
                isProj
                  ? '为所选项目的修 Bug / 外部工单单独配置分支与执行策略（例如当前分支直接改，不影响新功能开分支）。'
                  : '配置所有项目在修复 Bug 与外部工单时的默认差异化规则；右上角可切到单个项目单独覆盖。'
              )}

              <div class="setting-group">
                <div class="conn-group-head">
                  <div class="conn-group-title"><span>缺陷修复专属策略</span></div>
                  <span style="font-size:12px;color:var(--ag-text-tertiary);">命中条件：工单转入、带「缺陷修复 / 外部 Bug」标签或 Bug 模板任务</span>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>分支隔离策略${r.isolationMode ? ' <span class="proj-override-dot" title="已定制"></span>' : ''}</strong>
                    <span>集中修小 Bug 时可设为「原目录直接改」，新功能仍在「功能开发」保持独立分支</span>
                  </div>
                  <select class="ag-select" data-scenario-select="bugfix.isolationMode" data-scenario-scope="${esc(scope)}" style="min-width:190px;height:34px;">
                    <option value="" ${!r.isolationMode ? 'selected' : ''}>${inheritText}</option>
                    <option value="direct" ${r.isolationMode === 'direct' ? 'selected' : ''}>原目录直接改</option>
                    <option value="worktree" ${r.isolationMode === 'worktree' ? 'selected' : ''}>开启独立分支</option>
                  </select>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>执行方式${r.track ? ' <span class="proj-override-dot" title="已定制"></span>' : ''}</strong>
                    <span>常规小 Bug 推荐直接执行，复杂缺陷可先确认方案</span>
                  </div>
                  <select class="ag-select" data-scenario-select="bugfix.track" data-scenario-scope="${esc(scope)}" style="min-width:190px;height:34px;">
                    <option value="" ${!r.track ? 'selected' : ''}>${inheritText}</option>
                    <option value="fast" ${r.track === 'fast' ? 'selected' : ''}>直接执行</option>
                    <option value="slow" ${r.track === 'slow' ? 'selected' : ''}>先确认方案</option>
                  </select>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>修复默认模型${r.modelName ? ' <span class="proj-override-dot" title="已定制"></span>' : ''}</strong>
                    <span>可为缺陷修复单独指定模型，留空则沿用「功能开发」所选模型</span>
                  </div>
                  <select class="ag-select" data-scenario-select="bugfix.modelSelect" data-scenario-scope="${esc(scope)}" style="min-width:190px;height:34px;">
                    <option value="" ${!r.modelName ? 'selected' : ''}>${inheritText}</option>
                    ${models
                      .map((m) => `<option value="${esc(m.id)}" ${r.modelName === m.id ? 'selected' : ''}>${esc(m.label)}</option>`)
                      .join('')}
                    ${
                      r.modelName && !models.some((m) => m.id === r.modelName)
                        ? `<option value="${esc(r.modelName)}" selected>${esc(r.modelName)}</option>`
                        : ''
                    }
                  </select>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>修复分支前缀${r.branchPrefix ? ' <span class="proj-override-dot" title="已定制"></span>' : ''}</strong>
                    <span>当缺陷修复开启独立分支时使用的分支前缀（如 fix/xxx），留空沿用「功能开发」</span>
                  </div>
                  <div style="display:flex;align-items:center;gap:8px;">
                    <input
                      id="bugfixBranchPrefixInput"
                      type="text"
                      class="ag-input"
                      maxlength="24"
                      data-scenario-input="bugfix.branchPrefix"
                      data-scenario-scope="${esc(scope)}"
                      value="${esc(r.branchPrefix || '')}"
                      placeholder="如 fix（留空继承）"
                      style="width:140px;height:33px;font-family:var(--ag-font-mono);"
                    />
                    <button type="button" class="btn btn-outline btn-xs" id="btnSaveBugfixPrefix" data-scenario-scope="${esc(scope)}">保存</button>
                  </div>
                </div>
              </div>

              <div class="setting-group">
                <div class="conn-group-head">
                  <div class="conn-group-title"><span>外部工单联动</span></div>
                  <span style="font-size:12px;color:var(--ag-text-tertiary);">与外部缺陷平台同步、AI 根因分析及人工回写</span>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>外部工单连接器</strong>
                    <span>配置外部缺陷平台账号、项目映射与自动同步频率</span>
                  </div>
                  <button type="button" class="btn btn-outline btn-xs" data-jump-settings-tab="connectors">前往「外部连接器」 →</button>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>外部工单 AI 分析提示词</strong>
                    <span>定制点击「发起 AI 分析」时发送的只读排查步骤</span>
                  </div>
                  <button type="button" class="btn btn-outline btn-xs" data-jump-settings-tab="prompts">前往「派发提示词」 →</button>
                </div>
              </div>
            </div>
          `;
        } else if (state.settingsTab === 'review') {
          const scope = resolveSettingsScope();
          const isProj = scope !== '__GLOBAL__';
          if (isProj && state.projectConfigInfo?.workspacePath !== scope) {
            state.projectConfigWorkspace = scope;
            box.innerHTML = `<div class="settings-pane"><div class="col-empty" style="padding:48px 0;">加载项目配置中…</div></div>`;
            ensureProjectConfigLoaded(true).then(() => {
              if (state.view === 'settings' && state.settingsTab === 'review') renderSettingsPane();
            });
            return;
          }
          const ov = isProj ? getProjectLocalPrefs(scope) : {};
          const gPolicyMap = { ui_only: '仅看板手动完成', chat_confirmed: '对话确认后完结', auto_on_pass: '通过后自动完结' };
          const gMergeLabel = p.allowAgentMergeWorktree ? '允许' : '禁止';
          const gRevLabel = p.enableAutoCodeReview ? '开启' : '关闭';
          const gRevModeLabel = p.autoCodeReviewMode === 'new_conversation' ? '新开独立复审会话' : '原会话子代理';

          let projectGatesHtml = '';
          if (isProj) {
            const info = state.projectConfigInfo || {};
            if (!state.projectConfigDraft || state.projectConfigDraft.workspacePath !== scope) {
              initProjectConfigDraftFromInfo(info);
            }
            const d = state.projectConfigDraft;
            projectGatesHtml = `
              ${
                info.parseError
                  ? `<div class="conn-test-banner is-err" role="alert">配置解析失败，请先修复该项目的 .taskboard.json 后点击「重新加载」：${esc(info.parseError)}</div>`
                  : ''
              }
              <div class="setting-group">
                <div class="conn-group-head">
                  <div class="conn-group-title">
                    <span>自动检查命令</span>
                    <span class="conn-group-count">${d.qualityGates.length}</span>
                    <span class="triage-row-tag" style="${info.exists && !info.parseError ? 'background:var(--ag-accent-subtle);color:var(--ag-accent);' : ''}">
                      写入 .taskboard.json
                    </span>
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
                  <span style="font-size:12px;color:var(--ag-text-tertiary);">写入项目 .taskboard.json；开启后验收须提供逐项检查证据</span>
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
                      ? `<button type="button" class="btn btn-outline btn-sm" id="btnResetProjectConfig">移除 .taskboard.json</button>`
                      : `<span style="font-size:12px;color:var(--ag-text-tertiary);">上方个人偏好自动存本机库；仅此处检查命令与严格验收写入 .taskboard.json</span>`
                  }
                </div>
                <div style="display:flex;align-items:center;gap:8px;">
                  <button type="button" class="btn btn-outline btn-sm" id="btnReloadProjectConfig">重新加载</button>
                  <button type="button" class="btn btn-primary btn-sm" id="btnSaveProjectConfig" ${info.parseError ? 'disabled' : ''}>保存检查与严格验收</button>
                </div>
              </div>
            `;
          }

          box.innerHTML = `
            <div class="conn-page">
              ${renderSettingsScopeBarHtml(
                '复审与验收',
                isProj
                  ? '定制该项目的 AI 复审、验收合并策略（存本机库），以及仓库级自动检查命令与严格验收（.taskboard.json）。'
                  : '控制 AI 独立复审、验收确认与自动合并，以及日常防误改保护；切到具体项目可配置自动检查命令。'
              )}

              <div class="setting-group">
                <div class="conn-group-head">
                  <div class="conn-group-title"><span>复审、验收与合并</span></div>
                  <span style="font-size:12px;color:var(--ag-text-tertiary);">${isProj ? '个人偏好存本机库，不修改项目仓库' : '右上角可按项目单独覆盖'}</span>
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>提交报告后自动拉起 AI 独立复审${isProj && typeof ov.enableAutoCodeReview === 'boolean' ? ' <span class="proj-override-dot" title="已定制"></span>' : ''}</strong>
                    <span>由只读审查角色检查改动风险与遗漏（已自动完结的任务不重复触发）</span>
                  </div>
                  ${
                    isProj
                      ? `<select class="ag-select" data-proj-pref-select="enableAutoCodeReview" data-scope-ws="${esc(scope)}" style="height:34px;min-width:190px;">
                          <option value="" ${typeof ov.enableAutoCodeReview !== 'boolean' ? 'selected' : ''}>跟随全局（${gRevLabel}）</option>
                          <option value="true" ${ov.enableAutoCodeReview === true ? 'selected' : ''}>开启</option>
                          <option value="false" ${ov.enableAutoCodeReview === false ? 'selected' : ''}>关闭</option>
                        </select>`
                      : `<label class="switch">
                          <input type="checkbox" data-pref-toggle="enableAutoCodeReview" ${p.enableAutoCodeReview ? 'checked' : ''} />
                          <span class="slider"></span>
                        </label>`
                  }
                </div>
                <div class="setting-row" style="${(isProj ? (typeof ov.enableAutoCodeReview === 'boolean' ? ov.enableAutoCodeReview : p.enableAutoCodeReview) : p.enableAutoCodeReview) ? '' : 'opacity:0.55;'}">
                  <div class="setting-label">
                    <strong>自动复审执行方式${isProj && ov.autoCodeReviewMode ? ' <span class="proj-override-dot" title="已定制"></span>' : ''}</strong>
                    <span>默认在原修复会话内委派隔离只读子代理 code-reviewer，不额外新增会话</span>
                  </div>
                  ${
                    isProj
                      ? `<select class="ag-select" data-proj-pref-select="autoCodeReviewMode" data-scope-ws="${esc(scope)}" style="height:34px;min-width:190px;">
                          <option value="" ${!ov.autoCodeReviewMode ? 'selected' : ''}>跟随全局（${gRevModeLabel}）</option>
                          <option value="same_session_subagent" ${ov.autoCodeReviewMode === 'same_session_subagent' ? 'selected' : ''}>原会话子代理</option>
                          <option value="new_conversation" ${ov.autoCodeReviewMode === 'new_conversation' ? 'selected' : ''}>新开独立复审会话</option>
                        </select>`
                      : `<select class="ag-select" data-pref-select="autoCodeReviewMode" style="height:34px;min-width:190px;">
                          <option value="same_session_subagent" ${(p.autoCodeReviewMode || 'same_session_subagent') === 'same_session_subagent' ? 'selected' : ''}>原会话子代理</option>
                          <option value="new_conversation" ${p.autoCodeReviewMode === 'new_conversation' ? 'selected' : ''}>新开独立复审会话</option>
                        </select>`
                  }
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>验收确认方式 ${isProj ? (ov.agentCompletePolicy ? '<span class="proj-override-dot" title="已定制"></span>' : '') : renderOverridePillHtml('agentCompletePolicy')}</strong>
                    <span>控制 AI 完成开发并提交报告后，如何标记任务为已完成</span>
                  </div>
                  ${
                    isProj
                      ? `<select class="ag-select" data-proj-pref-select="agentCompletePolicy" data-scope-ws="${esc(scope)}" style="height:34px;min-width:190px;">
                          <option value="" ${!ov.agentCompletePolicy ? 'selected' : ''}>跟随全局（${gPolicyMap[p.agentCompletePolicy || 'chat_confirmed'] || '对话确认后完结'}）</option>
                          <option value="ui_only" ${ov.agentCompletePolicy === 'ui_only' ? 'selected' : ''}>仅看板手动完成</option>
                          <option value="chat_confirmed" ${ov.agentCompletePolicy === 'chat_confirmed' ? 'selected' : ''}>对话确认后完结</option>
                          <option value="auto_on_pass" ${ov.agentCompletePolicy === 'auto_on_pass' ? 'selected' : ''}>通过后自动完结</option>
                        </select>`
                      : `<select class="ag-select" data-pref-select="agentCompletePolicy" style="height:34px;min-width:190px;">
                          <option value="ui_only" ${p.agentCompletePolicy === 'ui_only' ? 'selected' : ''}>仅看板手动完成</option>
                          <option value="chat_confirmed" ${(p.agentCompletePolicy || 'chat_confirmed') === 'chat_confirmed' ? 'selected' : ''}>对话确认后完结</option>
                          <option value="auto_on_pass" ${p.agentCompletePolicy === 'auto_on_pass' ? 'selected' : ''}>通过后自动完结</option>
                        </select>`
                  }
                </div>
                <div class="setting-row">
                  <div class="setting-label">
                    <strong>完结时允许 Agent 自动合并分支 ${isProj ? (typeof ov.allowAgentMergeWorktree === 'boolean' ? '<span class="proj-override-dot" title="已定制"></span>' : '') : renderOverridePillHtml('allowAgentMergeWorktree')}</strong>
                    <span>仅对开启了独立分支（Git Worktree）的任务生效</span>
                  </div>
                  ${
                    isProj
                      ? `<select class="ag-select" data-proj-pref-select="allowAgentMergeWorktree" data-scope-ws="${esc(scope)}" style="min-width:190px;height:34px;">
                          <option value="" ${typeof ov.allowAgentMergeWorktree !== 'boolean' ? 'selected' : ''}>跟随全局（${gMergeLabel}）</option>
                          <option value="true" ${ov.allowAgentMergeWorktree === true ? 'selected' : ''}>允许自动合并</option>
                          <option value="false" ${ov.allowAgentMergeWorktree === false ? 'selected' : ''}>禁止自动合并</option>
                        </select>`
                      : `<label class="switch">
                          <input type="checkbox" data-pref-toggle="allowAgentMergeWorktree" ${p.allowAgentMergeWorktree ? 'checked' : ''} />
                          <span class="slider"></span>
                        </label>`
                  }
                </div>
              </div>

              ${
                !isProj
                  ? `<div class="setting-group">
                      <div class="conn-group-head">
                        <div class="conn-group-title"><span>日常防误改保护（全局）</span></div>
                        <span style="font-size:12px;color:var(--ag-text-tertiary);">防止并行开发改错目录、越过前置依赖或漏交报告</span>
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
                    <div class="setting-group">
                      <div class="conn-empty-row">如需为单个项目配置「自动检查命令」或「严格验收 (.taskboard.json)」，请在右上角将作用域切到对应项目。</div>
                    </div>`
                  : projectGatesHtml
              }
            </div>
          `;
        } else if (state.settingsTab === 'prompts') {
          const placeholders =
            Array.isArray(state.dispatchPromptPlaceholders) && state.dispatchPromptPlaceholders.length > 0
              ? state.dispatchPromptPlaceholders
              : FALLBACK_DISPATCH_PLACEHOLDERS;
          const customCount = countCustomizedPrompts(p);
          const cards = [
            {
              kind: 'fast',
              prefKey: 'dispatchPromptFast',
              inputId: 'promptEditorFast',
              title: '任务执行模板（直接执行 / 默认）',
              desc: '适用于「直接执行」轨道与方案已确认的任务；模型与思考强度由 agentapi --model 精确生效，默认直达主代理执行。',
            },
            {
              kind: 'plan',
              prefKey: 'dispatchPromptPlan',
              inputId: 'promptEditorPlan',
              title: '方案规划模板（先确认方案轨道）',
              desc: '适用于「先确认方案再编码」且方案尚未获批的任务，引导 AI 仅只读调研并调用 taskboard_submit_plan。',
            },
            {
              kind: 'subagent',
              prefKey: 'dispatchPromptSubagent',
              inputId: 'promptEditorSubagent',
              title: '子代理隔离模板（复用会话委派）',
              desc: '仅当「派发与验收 → 派发执行方式」设为「复用已有会话时委派子代理隔离」且投递到已有会话时使用。',
            },
            {
              kind: 'triage',
              prefKey: 'dispatchPromptTriage',
              inputId: 'promptEditorTriage',
              title: '外部工单 AI 分析模板',
              desc: '在「工单」视图点击「发起 AI 分析」或批量分析时发送，用于只读定位根因并回写结构化诊断。',
            },
            {
              kind: 'codeReview',
              prefKey: 'dispatchPromptCodeReview',
              inputId: 'promptEditorCodeReview',
              title: 'AI 独立代码复审模板',
              desc: '在任务详情点击「AI 复审」或开启提交报告后自动复审时发送，委派只读 code-reviewer 检查改动。',
            },
          ];

          box.innerHTML = `
            <div class="conn-page">
              <div class="section-header" style="margin-bottom:0;flex-wrap:wrap;gap:12px;">
                <div>
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                    <h2 style="margin-bottom:0;">派发提示词</h2>
                    <span class="triage-row-tag" style="${customCount > 0 ? 'background:var(--ag-accent-subtle);color:var(--ag-accent);' : ''}">
                      ${customCount > 0 ? `已自定义 ${customCount} 项` : '全部使用内置默认'}
                    </span>
                  </div>
                  <p style="margin-top:4px;">编辑派发给 AI 会话的完整消息模板。留空保存或点击「恢复默认」即回到插件内置模板。</p>
                </div>
                ${
                  customCount > 0
                    ? `<button type="button" class="btn btn-outline btn-sm" id="btnResetAllDispatchPrompts">全部恢复默认</button>`
                    : ''
                }
              </div>

              <div class="setting-group">
                <div class="conn-group-head">
                  <div class="conn-group-title"><span>可用变量占位符</span></div>
                  <span style="font-size:12px;color:var(--ag-text-tertiary);">点击变量胶囊可直接插入当前光标处（未聚焦编辑器时复制到剪贴板）</span>
                </div>
                <div class="prompt-vars-strip">
                  ${placeholders
                    .map(
                      (ph) => `
                    <button type="button" class="prompt-var-chip" data-insert-placeholder="${esc(ph.key)}" title="示例：${esc(ph.example || '无')}">
                      <code>${esc(ph.key)}</code>
                      <span>${esc(ph.label)}</span>
                    </button>`
                    )
                    .join('')}
                </div>
              </div>

              ${cards
                .map((c) => {
                  const defaultVal = getDefaultDispatchPrompt(c.kind);
                  const savedVal = String(p[c.prefKey] || '').trim();
                  const isCustom = Boolean(savedVal);
                  const displayVal = isCustom ? savedVal : defaultVal;
                  const warnHtml = getPromptMissingGuard(c.kind, displayVal);
                  const previewText = renderDispatchPromptPreviewText(displayVal);
                  return `
                    <div class="setting-group" data-prompt-card="${c.prefKey}">
                      <div class="conn-group-head">
                        <div class="conn-group-title">
                          <span>${esc(c.title)}</span>
                          <span class="triage-row-tag" style="${isCustom ? 'background:var(--ag-accent-subtle);color:var(--ag-accent);' : ''}">
                            ${isCustom ? '已自定义' : '默认'}
                          </span>
                        </div>
                        <button type="button" class="btn btn-outline btn-xs" data-reset-prompt-key="${c.prefKey}" data-prompt-kind="${c.kind}" ${isCustom ? '' : 'title="当前已为默认模板"'}>恢复默认</button>
                      </div>
                      <div class="prompt-editor-body">
                        <div style="font-size:12px;color:var(--ag-text-tertiary);line-height:1.5;">${esc(c.desc)}</div>
                        <textarea id="${c.inputId}" class="ag-textarea prompt-textarea" data-prompt-editor="${c.prefKey}" data-prompt-kind="${c.kind}" spellcheck="false">${esc(displayVal)}</textarea>
                        <div class="prompt-warn-bar ${warnHtml ? '' : 'hidden'}" data-prompt-warn="${c.prefKey}">
                          <span>⚠ ${warnHtml}</span>
                        </div>
                        <details class="prompt-preview-fold">
                          <summary>
                            <span>预览渲染效果（使用示例任务填充变量）</span>
                            <span>展开</span>
                          </summary>
                          <pre class="prompt-preview-box" data-prompt-preview="${c.prefKey}">${esc(previewText)}</pre>
                        </details>
                        <div class="prompt-card-foot">
                          <span style="font-size:11.5px;color:var(--ag-text-tertiary);">内容与默认一致时保存将自动标记为「默认」，便于后续跟随插件升级。</span>
                          <button type="button" class="btn btn-primary btn-xs" data-save-prompt-key="${c.prefKey}" data-prompt-kind="${c.kind}">保存模板</button>
                        </div>
                      </div>
                    </div>
                  `;
                })
                .join('')}

              <div class="setting-group">
                <div class="conn-group-head">
                  <div class="conn-group-title">
                    <span>全局 UI 截图验收指引（对应 <code>{{uiBlock}}</code>）</span>
                    ${renderOverridePillHtml('uiVerificationPrompt')}
                    <span class="triage-row-tag" style="${p.uiVerificationPrompt ? 'background:var(--ag-accent-subtle);color:var(--ag-accent);' : ''}">
                      ${p.uiVerificationPrompt ? '已自定义' : '默认'}
                    </span>
                  </div>
                  ${p.uiVerificationPrompt ? '<button type="button" class="btn btn-outline btn-xs" id="btnClearUiVerifyPrompt">恢复默认</button>' : ''}
                </div>
                <div class="prompt-editor-body">
                  <div style="font-size:12px;color:var(--ag-text-tertiary);line-height:1.5;">
                    自动附加给带 UI 标签任务的 <code>{{uiBlock}}</code> 位置（支持 <code>{specPath}</code> 占位符）；留空则使用内置默认指引。
                  </div>
                  <textarea id="uiVerifyPromptInput" class="ag-textarea prompt-textarea" style="min-height:86px;" placeholder="留空使用内置默认 UI 截图验收指引…">${esc(p.uiVerificationPrompt || '')}</textarea>
                  <div class="prompt-card-foot">
                    <span style="font-size:11.5px;color:var(--ag-text-tertiary);">可在「项目规则」的 .taskboard.json 中按单个项目覆盖。</span>
                    <button type="button" class="btn btn-primary btn-xs" id="btnSaveUiVerifyPrompt">保存指引</button>
                  </div>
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
