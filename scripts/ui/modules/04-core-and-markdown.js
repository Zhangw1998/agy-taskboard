      const COLUMNS = [
        { key: 'pending', label: '待处理', dot: 'dot-pending' },
        { key: 'in_progress', label: '进行中', dot: 'dot-in_progress' },
        { key: 'review', label: '待确认', dot: 'dot-review' },
        { key: 'done', label: '已完成', dot: 'dot-done' },
      ];

      const STATUS_LABELS = {
        pending: '待处理',
        in_progress: '进行中',
        review: '待确认',
        done: '已完成',
        archived: '已归档',
      };

      const EFFORT_LABELS = {
        auto: '自动',
        low: '低 (Low)',
        medium: '中 (Medium)',
        high: '高 (High)',
        xhigh: '超高 (Extra)',
        max: '最大 (Max)',
      };

      const FALLBACK_AGENT_MODELS = [];

      const CRON_PRESETS = [
        { val: '', label: '不重复' },
        { val: '0 9 * * *', label: '每天 09:00' },
        { val: '0 9 * * 1-5', label: '工作日 09:00' },
        { val: '0 9 * * 1', label: '每周一 09:00' },
        { val: '0 * * * *', label: '每小时整点' },
      ];

      const TAG_COLOR_OPTIONS = [
        { key: 'purple', label: '蓝紫' },
        { key: 'emerald', label: '翠绿' },
        { key: 'cyan', label: '青色' },
        { key: 'amber', label: '橙黄' },
        { key: 'blue', label: '湖蓝' },
        { key: 'indigo', label: '靛蓝' },
        { key: 'slate', label: '中性灰' },
        { key: 'rose', label: '玫红' },
      ];

      const FALLBACK_TAG_CATALOG = [
        { name: 'UI', color: 'purple' },
        { name: '业务逻辑', color: 'emerald' },
        { name: '数据/接口', color: 'cyan' },
        { name: '架构/工程', color: 'amber' },
        { name: '测试/验收', color: 'blue' },
        { name: 'SDK/平台', color: 'indigo' },
        { name: '文档/规范', color: 'slate' },
        { name: '缺陷修复', color: 'rose' },
      ];

      const LIVE_POLL_INTERVAL_MS = 3000;

      const state = {
        view: 'board',
        layout: 'kanban',
        overviewTasks: null,
        features: [],
        overviewSection: 'plan',
        overviewGroup: 'open',
        overviewPage: 0,
        settingsTab: 'general',
        selectedProject: '__ALL__',
        searchQuery: '',
        priorityFilter: '',
        moduleFilter: '',
        tagFilter: '',
        sortBy: 'priority_updated',
        humanOnly: false,
        batchMode: false,
        projects: [],
        modelCatalog: {
          models: FALLBACK_AGENT_MODELS,
          effortLabels: EFFORT_LABELS,
        },
        tagCatalog: FALLBACK_TAG_CATALOG.map((x) => ({ ...x })),
        tasks: [],
        templates: [],
        preferences: {
          theme: 'auto',
          defaultLayout: 'kanban',
          compactMode: false,
          autoRefreshBoard: true,
          expandUiArtifactsByDefault: false,
          showModelOnCards: true,
          sortBy: 'priority_updated',
          doneColumnLimit: 50,
          collapseDone: false,
          collapsedColumns: [],
          defaultTrack: 'fast',
          defaultModelTier: 'inherit',
          defaultModelName: '',
          defaultReasoningEffort: 'auto',
          defaultIsolation: 'worktree',
          branchPreset: 'task/slug-id',
          branchPrefix: 'feat',
          autoBindAgentsMd: true,
          enableDependencies: true,
          gateAgentClaim: true,
          gateManualDispatch: true,
          enableWorktreeFence: true,
          enableStopGate: true,
          agentCompletePolicy: 'chat_confirmed',
          allowAgentMergeWorktree: false,
          defaultDispatchTarget: 'project',
          projectSessionStrategy: 'new',
          projectGlobalFallback: 'ask',
          dispatchExecutionMode: 'direct',
          dispatchPromptFast: '',
          dispatchPromptPlan: '',
          dispatchPromptSubagent: '',
          dispatchPromptTriage: '',
          dispatchPromptCodeReview: '',
          uiVerificationPrompt: '',
          enableAutoCodeReview: false,
          autoCodeReviewMode: 'same_session_subagent',
          scenarios: {
            bugfix: { isolationMode: '', track: '', branchPrefix: '', modelName: '', modelTier: '', reasoningEffort: '' },
            feature: { isolationMode: '', track: '', branchPrefix: '', modelName: '', modelTier: '', reasoningEffort: '' },
          },
          autoCheckUpdates: true,
          autoCaptureSessions: false,
        },
        projectPreferences: {},
        settingsScope: '__GLOBAL__',
        defaultDispatchPrompts: null,
        dispatchPromptPlaceholders: [],
        lastFocusedPromptInputId: '',
        updateStatus: null,
        triageSummary: null,
        triage: {
          loaded: false,
          loading: false,
          syncing: false,
          detailLoading: false,
          connectorsLoaded: false,
          connectorsDir: '',
          plugins: [],
          pluginErrors: [],
          connections: [],
          items: [],
          counts: { inbox: 0, in_progress: 0, ready_writeback: 0, synced: 0, ignored: 0, total: 0 },
          facets: { severities: [], remoteStatuses: [], assignees: [] },
          stage: 'inbox',
          connectionFilter: '',
          search: '',
          severityFilter: '',
          remoteStatusFilter: '',
          assigneeFilter: '',
          sort: 'modified_desc',
          batchMode: false,
          selectedIds: new Set(),
          dispatchedItemIds: new Set(),
          selectedItemId: '',
          activeDetail: null,
          editingConn: null,
          remoteProjectsCache: [],
          remoteProjectsLoading: false,
          statusMapCache: {},
          statusMapLoading: false,
          manualRemoteProjectInput: false,
          manualWritebackStatusInput: false,
          connTestState: null,
          filterPopOpen: false,
          syncMenuOpen: false,
          moreStageOpen: false,
          detailMoreOpen: false,
          narrowDetailOpen: false,
          noteDrawerOpen: false,
          noteDraftItemId: '',
          noteDraftText: undefined,
          noteSaveState: '',
          writebackModalIds: [],
        },
        dataDir: '',
        lastDigest: '',
        lastProjectOptionsSig: '',
        lastModuleFilterSig: '',
        lastTagFilterSig: '',
        pollInFlight: false,
        dragTaskId: null,
        justSyncedIds: new Set(),
        selectedIds: new Set(),
        activeTask: null,
        detailReqSeq: 0,
        pointerPressed: false,
        detailTab: 'overview',
        detailDescPreview: true,
        detailPromptEditing: false,
        detailDirty: false,
        specRawMode: false,
        diffCache: null,
        diffShowAllFiles: false,
        diffShowRawPatch: false,
        diffExpandedFiles: new Set(),
        specCache: null,
        artifactPreviews: {},
        artifactsLoadedForTaskId: '',
        artifactGroupExpanded: { heatmap: false, device: false },
        lightboxItems: [],
        lightboxIndex: -1,
        composer: null,
        tplDraft: null,
        hostTheme: null,
        hostSupportsMessage: null,
        hostWorkspacePath: '',
        hostVariables: {},
        filterPopoverOpen: false,
        catalogOpen: false,
        catalogTab: 'templates',
        runtimeHealth: null,
        projectConfigWorkspace: '',
        projectConfigInfo: null,
        projectConfigDraft: null,
        uiVersion: '',
        uiUpdateAvailable: false,
        backupsDir: '',
        savedBackups: [],
        lastBackupPath: '',
      };

      const tbLifecycle = new AbortController();
      const tbTimers = new Set();
      window.__TB_DISPOSE_INSTANCE__ = () => {
        try {
          tbLifecycle.abort();
        } catch {}
        for (const t of tbTimers) {
          clearInterval(t);
          clearTimeout(t);
        }
        tbTimers.clear();
      };

      /* =====================================================================
         MCP Apps JSON-RPC PostMessage Transport + Host Style Sync
         ===================================================================== */
      let rpcSeq = 1;
      const pendingRpc = new Map();

      function sendRpc(method, params, timeoutMs = 25000) {
        return new Promise((resolve, reject) => {
          const id = `tb_${rpcSeq++}`;
          const timer = setTimeout(() => {
            pendingRpc.delete(id);
            reject(new Error(`请求超时: ${method}`));
          }, timeoutMs);
          pendingRpc.set(id, { resolve, reject, timer });
          window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
        });
      }

      function normalizeHostWorkspacePath(rawVal) {
        const raw = String(rawVal || '').trim();
        if (!raw || raw === '__ALL__' || raw === '__GLOBAL__') return '';
        if (raw.startsWith('file://')) {
          try {
            return decodeURIComponent(new URL(raw).pathname).replace(/\/+$/, '');
          } catch {
            return raw.replace(/^file:\/\//, '').replace(/\/+$/, '');
          }
        }
        return raw.startsWith('/') ? raw.replace(/\/+$/, '') : raw;
      }

      function applyHostContext(hostCtx, initRes = null) {
        if (initRes && typeof initRes === 'object') {
          const caps = initRes.hostCapabilities || initRes.capabilities;
          if (caps && typeof caps === 'object' && ('message' in caps || 'updateModelContext' in caps || Object.keys(caps).length === 0)) {
            state.hostSupportsMessage = Boolean(caps.message);
          }
        }
        if (!hostCtx || typeof hostCtx !== 'object') return;
        if (hostCtx.theme === 'light' || hostCtx.theme === 'dark') {
          state.hostTheme = hostCtx.theme;
        }
        const rawHostWs =
          hostCtx.workspacePath ||
          hostCtx.workspaceUri ||
          hostCtx.cwd ||
          (Array.isArray(hostCtx.workspacePaths) && hostCtx.workspacePaths[0]) ||
          (Array.isArray(hostCtx.workspaceUris) && hostCtx.workspaceUris[0]) ||
          '';
        const normHostWs = normalizeHostWorkspacePath(rawHostWs);
        if (normHostWs) {
          state.hostWorkspacePath = normHostWs;
        }
        if (hostCtx.styles?.variables && typeof hostCtx.styles.variables === 'object') {
          state.hostVariables = { ...hostCtx.styles.variables };
        }
        if (typeof hostCtx.styles?.css?.fonts === 'string') {
          const fontEl = document.getElementById('mcp-host-fonts');
          if (fontEl) fontEl.textContent = hostCtx.styles.css.fonts;
        }
        syncEffectiveTheme();
      }

      function syncEffectiveTheme() {
        const pref = state.preferences?.theme || 'auto';
        let effective = pref;
        if (pref === 'auto') {
          effective =
            state.hostTheme ||
            (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
        }

        const root = document.documentElement;
        root.setAttribute('data-theme', effective);
        root.style.colorScheme = effective;

        const shouldApplyHostVars =
          pref === 'auto' || !state.hostTheme || state.hostTheme === effective;

        for (const key of Object.keys(state.hostVariables)) {
          if (shouldApplyHostVars && state.hostVariables[key]) {
            root.style.setProperty(key, state.hostVariables[key]);
          } else {
            root.style.removeProperty(key);
          }
        }

        const shell = document.getElementById('appShell');
        if (shell) {
          shell.classList.toggle('compact-cards', Boolean(state.preferences?.compactMode));
        }
        updateLiveDotVisual();
      }

      window.addEventListener('message', (ev) => {
        const msg = ev.data;
        if (!msg || typeof msg !== 'object') return;

        if (msg.id && pendingRpc.has(msg.id)) {
          const entry = pendingRpc.get(msg.id);
          clearTimeout(entry.timer);
          pendingRpc.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || 'RPC Error'));
          } else {
            entry.resolve(msg.result);
          }
          return;
        }

        if (msg.method === 'ui/notifications/host-context-changed') {
          applyHostContext(msg.params?.hostContext || msg.params);
        } else if (msg.method === 'ui/notifications/tool-input') {
          const ws = msg.params?.arguments?.workspacePath;
          if (ws) {
            const norm = normalizeHostWorkspacePath(ws);
            const matched = (state.projects || []).find(
              (p) => p.path === norm || p.name.toLowerCase() === String(ws).trim().toLowerCase()
            );
            const resolvedPath = matched ? matched.path : norm;
            if (resolvedPath && resolvedPath !== '__ALL__') {
              state.hostWorkspacePath = resolvedPath;
              state.selectedProject = resolvedPath;
            }
            refreshSnapshot(true);
          }
        }
      }, { signal: tbLifecycle.signal });

      async function callUiAction(action, payload = {}, timeoutMs = 25000) {
        const res = await sendRpc(
          'tools/call',
          {
            name: 'taskboard_ui_action',
            arguments: { action, payload },
          },
          timeoutMs
        );
        const text = res?.content?.[0]?.text || '{}';
        if (res?.isError) {
          throw new Error(text);
        }
        return JSON.parse(text);
      }

      async function launchBackgroundConversation(promptText) {
        if (!promptText) return false;
        try {
          await sendRpc('ui/message', {
            role: 'user',
            content: { type: 'text', text: promptText },
            _meta: { 'com.google.antigravity/message': { target: 'new' } },
          });
          state.hostSupportsMessage = true;
          return true;
        } catch {
          state.hostSupportsMessage = false;
          return false;
        }
      }

      /* =====================================================================
         Utilities, Safe Markdown Renderer & Copy Helper
         ===================================================================== */
      let toastTimer = null;
      function showToast(msg) {
        const el = document.getElementById('toastEl');
        el.textContent = msg;
        el.classList.remove('hidden');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
      }

      let activeAppDialog = null;

      function closeAppDialog(result) {
        const backdrop = document.getElementById('appDialogBackdrop');
        if (backdrop) backdrop.classList.add('hidden');
        const current = activeAppDialog;
        activeAppDialog = null;
        if (current) current.resolve(result);
      }

      function readAppDialogPayload(action) {
        const current = activeAppDialog;
        const field = current?.multiline
          ? document.getElementById('appDialogTextarea')
          : document.getElementById('appDialogInput');
        const value = current?.mode === 'prompt' ? String(field?.value || '') : '';
        const selectEl = document.getElementById('appDialogSelect');
        const selectValue = current?.hasSelect && selectEl ? String(selectEl.value || '') : '';
        const options = {};
        document.querySelectorAll('#appDialogOptionsWrap input[data-dialog-opt]').forEach((el) => {
          options[el.dataset.dialogOpt] = Boolean(el.checked);
        });
        return { confirmed: action === 'confirm', action, value, selectValue, options };
      }

      function openAppDialog(opts = {}) {
        if (activeAppDialog) closeAppDialog({ confirmed: false, action: 'cancel', value: '', selectValue: '', options: {} });
        return new Promise((resolve) => {
          const backdrop = document.getElementById('appDialogBackdrop');
          const titleEl = document.getElementById('appDialogTitle');
          const msgEl = document.getElementById('appDialogMessage');
          const inputWrap = document.getElementById('appDialogInputWrap');
          const inputEl = document.getElementById('appDialogInput');
          const textareaEl = document.getElementById('appDialogTextarea');
          const hintEl = document.getElementById('appDialogHint');
          const selectWrap = document.getElementById('appDialogSelectWrap');
          const selectLabelEl = document.getElementById('appDialogSelectLabel');
          const selectEl = document.getElementById('appDialogSelect');
          const optionsWrap = document.getElementById('appDialogOptionsWrap');
          const altBtn = document.getElementById('appDialogAltBtn');
          const cancelBtn = document.getElementById('appDialogCancelBtn');
          const confirmBtn = document.getElementById('appDialogConfirmBtn');

          const mode = opts.mode || 'confirm';
          const multiline = Boolean(opts.multiline);
          const required = Boolean(opts.required);
          const modalEl = document.getElementById('appDialogModal');
          if (modalEl) {
            modalEl.style.width = opts.width || (multiline ? 'min(660px, 94vw)' : 'min(520px, 92vw)');
          }

          titleEl.textContent = opts.title || (mode === 'prompt' ? '请输入内容' : '请确认操作');
          msgEl.textContent = opts.message || '';
          msgEl.classList.toggle('hidden', !opts.message);

          inputWrap.classList.toggle('hidden', mode !== 'prompt');
          inputEl.classList.toggle('hidden', mode !== 'prompt' || multiline);
          textareaEl.classList.toggle('hidden', mode !== 'prompt' || !multiline);
          if (mode === 'prompt') {
            const field = multiline ? textareaEl : inputEl;
            field.value = opts.defaultValue || '';
            field.placeholder = opts.placeholder || '';
            hintEl.textContent = opts.hint || '';
            hintEl.classList.toggle('hidden', !opts.hint);
          } else {
            hintEl.classList.add('hidden');
          }

          const selectCfg = opts.select && Array.isArray(opts.select.options) && opts.select.options.length > 0 ? opts.select : null;
          if (selectWrap && selectEl) {
            if (selectCfg) {
              if (selectLabelEl) {
                selectLabelEl.textContent = selectCfg.label || '选择目标';
                selectLabelEl.classList.toggle('hidden', !selectCfg.label);
              }
              const selVal = String(selectCfg.value ?? selectCfg.options[0]?.value ?? '');
              selectEl.innerHTML = selectCfg.options
                .map((opt) => `<option value="${esc(opt.value)}" ${String(opt.value) === selVal ? 'selected' : ''}>${esc(opt.label)}</option>`)
                .join('');
              selectWrap.classList.remove('hidden');
            } else {
              selectEl.innerHTML = '';
              selectWrap.classList.add('hidden');
            }
          }

          const checkboxes = Array.isArray(opts.checkboxes) ? opts.checkboxes : [];
          if (checkboxes.length > 0) {
            optionsWrap.innerHTML = checkboxes
              .map(
                (cb) => `
                  <label style="display:flex;align-items:center;gap:8px;font-size:13px;color:var(--ag-text-primary);cursor:pointer;">
                    <input type="checkbox" data-dialog-opt="${esc(cb.key)}" ${cb.checked ? 'checked' : ''} style="width:15px;height:15px;" />
                    <span>${esc(cb.label)}</span>
                  </label>
                `
              )
              .join('');
            optionsWrap.classList.remove('hidden');
          } else {
            optionsWrap.innerHTML = '';
            optionsWrap.classList.add('hidden');
          }

          if (opts.altText) {
            altBtn.textContent = opts.altText;
            altBtn.className = `btn ${opts.altDanger ? 'btn-danger' : 'btn-outline'} btn-md`;
          } else {
            altBtn.className = 'btn btn-outline btn-md hidden';
          }

          cancelBtn.textContent = opts.cancelText || '取消';
          confirmBtn.textContent = opts.confirmText || '确认';
          confirmBtn.className = `btn ${opts.danger ? 'btn-danger' : 'btn-primary'} btn-md`;

          activeAppDialog = { resolve, mode, multiline, required, hasSelect: Boolean(selectCfg) };
          backdrop.classList.remove('hidden');

          setTimeout(() => {
            if (mode === 'prompt') {
              const field = multiline ? textareaEl : inputEl;
              field.focus();
              if (!multiline && field.value) field.select();
            } else {
              confirmBtn.focus();
            }
          }, 0);
        });
      }

      async function uiConfirm(message, opts = {}) {
        const res = await openAppDialog({
          mode: 'confirm',
          title: opts.title || '确认操作',
          message,
          confirmText: opts.confirmText || '确认',
          cancelText: opts.cancelText || '取消',
          danger: Boolean(opts.danger),
        });
        return res.confirmed;
      }

      async function uiPrompt(message, defaultValue = '', opts = {}) {
        const res = await openAppDialog({
          mode: 'prompt',
          title: opts.title || '请输入',
          message,
          defaultValue,
          placeholder: opts.placeholder || '',
          hint: opts.hint || '',
          multiline: Boolean(opts.multiline),
          required: Boolean(opts.required),
          confirmText: opts.confirmText || '确认',
          cancelText: opts.cancelText || '取消',
        });
        return res.confirmed ? res.value : null;
      }

      function esc(str) {
        return String(str ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');
      }

      async function copyText(text, label = '内容') {
        if (!text) return;
        try {
          await navigator.clipboard.writeText(String(text));
          showToast(`已复制${label}：${text}`);
        } catch {
          const ta = document.createElement('textarea');
          ta.value = String(text);
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
          showToast(`已复制${label}：${text}`);
        }
      }

      function fmtTime(ms) {
        if (!ms) return '—';
        const d = new Date(Number(ms));
        const pad = (n) => String(n).padStart(2, '0');
        return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      }

      const DISPATCH_TARGET_PROJECT_NEW = '__PROJECT_NEW__';
      const DISPATCH_TARGET_DISPATCHER = '__DISPATCHER__';

      function getProjectMetaByWorkspace(workspacePath) {
        if (!workspacePath) return null;
        return (state.projects || []).find((p) => p.path === workspacePath) || null;
      }

      function getProjectLocalPrefs(workspacePath) {
        if (!workspacePath) return {};
        return (state.projectPreferences && state.projectPreferences[workspacePath]) || {};
      }

      function getEffectiveProjectPrefs(workspacePath) {
        const g = state.preferences || {};
        const ov = getProjectLocalPrefs(workspacePath);
        const proj = getProjectMetaByWorkspace(workspacePath);
        return {
          defaultDispatchTarget:
            ov.defaultDispatchTarget ||
            (proj?.defaultDispatchTarget === 'project' || proj?.defaultDispatchTarget === 'dispatcher'
              ? proj.defaultDispatchTarget
              : '') ||
            (state.projectConfigInfo?.workspacePath === workspacePath
              ? state.projectConfigInfo?.config?.defaultDispatchTarget || ''
              : '') ||
            (g.defaultDispatchTarget === 'dispatcher' ? 'dispatcher' : 'project'),
          projectSessionStrategy: ov.projectSessionStrategy || g.projectSessionStrategy || 'new',
          projectGlobalFallback: ov.projectGlobalFallback || g.projectGlobalFallback || 'ask',
          dispatchExecutionMode: ov.dispatchExecutionMode || g.dispatchExecutionMode || 'direct',
          agentCompletePolicy: ov.agentCompletePolicy || g.agentCompletePolicy || 'chat_confirmed',
          enableAutoCodeReview:
            typeof ov.enableAutoCodeReview === 'boolean' ? ov.enableAutoCodeReview : Boolean(g.enableAutoCodeReview),
          autoCodeReviewMode: ov.autoCodeReviewMode || g.autoCodeReviewMode || 'same_session_subagent',
          defaultIsolation: ov.defaultIsolation || g.defaultIsolation || 'worktree',
          defaultTrack: ov.defaultTrack || g.defaultTrack || 'fast',
          branchPreset: ov.branchPreset || g.branchPreset || 'task/slug-id',
          branchPrefix: ov.branchPrefix || g.branchPrefix || 'feat',
        };
      }

      function getEffectiveDispatchTargetForWorkspace(workspacePath) {
        return getEffectiveProjectPrefs(workspacePath).defaultDispatchTarget === 'dispatcher' ? 'dispatcher' : 'project';
      }

      function getProjectDefaultConversationId(workspacePath) {
        const localOv = getProjectLocalPrefs(workspacePath);
        if (localOv?.defaultConversationId) return localOv.defaultConversationId;
        const proj = getProjectMetaByWorkspace(workspacePath);
        if (proj?.defaultConversationId) return proj.defaultConversationId;
        if (state.projectConfigInfo?.workspacePath === workspacePath) {
          return state.projectConfigInfo?.config?.defaultConversationId || '';
        }
        return '';
      }

      function canHostCreateProjectConversation(workspacePath) {
        if (state.hostSupportsMessage === false) return false;
        if (state.hostWorkspacePath && workspacePath && state.hostWorkspacePath !== workspacePath) {
          return false;
        }
        return true;
      }

      function canCreateProjectConversationViaApi(workspacePath) {
        const proj = getProjectMetaByWorkspace(workspacePath);
        return Boolean(proj?.id && state.runtimeHealth?.projectNewConversationAvailable);
      }

      async function tryCreateProjectNewConversation(taskId, workspacePath, customPrompt = '') {
        if (!canCreateProjectConversationViaApi(workspacePath)) return null;
        try {
          const res = await callUiAction('dispatch_now', {
            taskId,
            targetConversationId: DISPATCH_TARGET_PROJECT_NEW,
            customPrompt: customPrompt || undefined,
          });
          const proj = getProjectMetaByWorkspace(workspacePath);
          const projTitle = proj?.name || (workspacePath ? workspacePath.split('/').pop() : '对应项目');
          return {
            launched: true,
            createdInProject: Boolean(res?.createdInProject || res?.queued),
            toast: `已在项目「${projTitle}」中新开会话执行：${taskId}`,
          };
        } catch {
          return null;
        }
      }

      function buildDispatchTargetOptionsHtml(workspacePath, selectedValue = '') {
        const cur = String(selectedValue || '').trim();
        const proj = getProjectMetaByWorkspace(workspacePath);
        const sessions = proj?.recentSessions || [];
        const effTarget = getEffectiveDispatchTargetForWorkspace(workspacePath);
        const defConvId = getProjectDefaultConversationId(workspacePath);
        const defSession = defConvId ? sessions.find((s) => s.id === defConvId) : null;
        const defaultLabel =
          effTarget === 'dispatcher'
            ? '默认：taskboard/dispatcher 新开对话'
            : defSession
              ? `默认：项目会话（${defSession.title}）`
              : '默认：在对应项目中执行';
        const projGroupLabel = proj?.name ? `对应项目（${proj.name}）` : '对应项目会话';

        const hasCustomPinned =
          cur &&
          cur !== DISPATCH_TARGET_PROJECT_NEW &&
          cur !== DISPATCH_TARGET_DISPATCHER &&
          !sessions.some((s) => s.id === cur);

        return `
          <option value="" ${!cur ? 'selected' : ''}>${esc(defaultLabel)}</option>
          <optgroup label="${esc(projGroupLabel)}">
            <option value="${DISPATCH_TARGET_PROJECT_NEW}" ${cur === DISPATCH_TARGET_PROJECT_NEW ? 'selected' : ''}>在对应项目中新开对话</option>
            ${sessions
              .map(
                (s) =>
                  `<option value="${esc(s.id)}" ${cur === s.id ? 'selected' : ''}>项目会话：${esc(s.title)}</option>`
              )
              .join('')}
            ${hasCustomPinned ? `<option value="${esc(cur)}" selected>项目会话：${esc(cur.slice(0, 12))}</option>` : ''}
          </optgroup>
          <optgroup label="后台独立调度空间">
            <option value="${DISPATCH_TARGET_DISPATCHER}" ${cur === DISPATCH_TARGET_DISPATCHER ? 'selected' : ''}>在 taskboard/dispatcher 中新开对话</option>
          </optgroup>
        `;
      }

      function resolveDispatchPlan(workspacePath, rawSelection = '') {
        const sel = String(rawSelection || '').trim();
        if (sel && sel !== DISPATCH_TARGET_PROJECT_NEW && sel !== DISPATCH_TARGET_DISPATCHER && !sel.startsWith('__')) {
          return { kind: 'project_session', conversationId: sel };
        }
        if (sel === DISPATCH_TARGET_DISPATCHER) {
          return { kind: 'dispatcher', conversationId: '' };
        }
        if (sel === DISPATCH_TARGET_PROJECT_NEW) {
          return { kind: 'project_new', conversationId: '' };
        }
        const effTarget = getEffectiveDispatchTargetForWorkspace(workspacePath);
        if (effTarget === 'dispatcher') {
          return { kind: 'dispatcher', conversationId: '' };
        }
        const defConvId = getProjectDefaultConversationId(workspacePath);
        if (defConvId && !defConvId.startsWith('__')) {
          return { kind: 'project_session', conversationId: defConvId };
        }
        return { kind: 'project_new', conversationId: '' };
      }

      async function fallbackProjectDispatchWhenHostUnavailable(taskId, workspacePath, customPrompt = '') {
        const proj = getProjectMetaByWorkspace(workspacePath);
        const sessions = proj?.recentSessions || [];
        const fallback = getEffectiveProjectPrefs(workspacePath).projectGlobalFallback || 'ask';
        const projTitle = proj?.name || (workspacePath ? workspacePath.split('/').pop() : '目标项目');

        if (fallback === 'reuse_recent' && sessions.length > 0) {
          await callUiAction('dispatch_now', {
            taskId,
            targetConversationId: sessions[0].id,
            customPrompt: customPrompt || undefined,
          });
          return { launched: true, toast: `已投递至项目会话「${sessions[0].title}」` };
        }

        const canApiNew = canCreateProjectConversationViaApi(workspacePath);
        if (fallback === 'ask' && (sessions.length > 0 || canApiNew)) {
          const selectOptions = [
            ...(canApiNew ? [{ value: DISPATCH_TARGET_PROJECT_NEW, label: `在项目「${projTitle}」中新开会话（推荐）` }] : []),
            ...sessions.map((s) => ({ value: s.id, label: s.title })),
          ];
          const dlg = await openAppDialog({
            mode: 'confirm',
            title: `选择项目会话执行 · ${projTitle}`,
            message: canApiNew
              ? `可直接在项目「${projTitle}」中新开会话、投递到已有会话，或改用 taskboard/dispatcher 后台空间：`
              : '当前看板处于全屏或跨项目视图，宿主暂不支持直接在该项目窗口中新建空白会话。可投递到该项目已有会话中执行，或改用 taskboard/dispatcher 后台空间：',
            select: {
              label: `项目「${projTitle}」执行会话`,
              value: selectOptions[0].value,
              options: selectOptions,
            },
            confirmText: '开始执行',
            altText: '改用 taskboard/dispatcher 新开',
            cancelText: '取消',
          });
          if (dlg.action === 'confirm') {
            const chosenId = dlg.selectValue || selectOptions[0].value;
            if (chosenId === DISPATCH_TARGET_PROJECT_NEW) {
              await callUiAction('dispatch_now', {
                taskId,
                targetConversationId: DISPATCH_TARGET_PROJECT_NEW,
                customPrompt: customPrompt || undefined,
              });
              return { launched: true, toast: `已在项目「${projTitle}」中新开会话执行：${taskId}` };
            }
            const chosenTitle = sessions.find((s) => s.id === chosenId)?.title || chosenId.slice(0, 8);
            await callUiAction('dispatch_now', {
              taskId,
              targetConversationId: chosenId,
              customPrompt: customPrompt || undefined,
            });
            return { launched: true, toast: `已投递至项目会话「${chosenTitle}」` };
          }
          if (dlg.action === 'alt') {
            await callUiAction('dispatch_now', {
              taskId,
              customPrompt: customPrompt || undefined,
            });
            return { launched: true, toast: `已在 taskboard/dispatcher 启动执行：${taskId}` };
          }
          return { launched: false, canceled: true, toast: '' };
        }

        await callUiAction('dispatch_now', {
          taskId,
          customPrompt: customPrompt || undefined,
        });
        return {
          launched: true,
          toast:
            sessions.length === 0
              ? `该项目尚无历史会话，已在 taskboard/dispatcher 启动 ${taskId}（在项目侧边栏打开看板可直接新建项目会话）`
              : `已在 taskboard/dispatcher 启动执行：${taskId}`,
        };
      }

      async function chooseProjectSessionDialog({ workspacePath, title = '', allowDispatcher = true, message = '' }) {
        const proj = getProjectMetaByWorkspace(workspacePath);
        const sessions = proj?.recentSessions || [];
        const projTitle = proj?.name || (workspacePath ? workspacePath.split('/').pop() : '目标项目');
        const canNewInProj =
          canCreateProjectConversationViaApi(workspacePath) || canHostCreateProjectConversation(workspacePath);
        const selectOptions = [
          ...(canNewInProj
            ? [{ value: DISPATCH_TARGET_PROJECT_NEW, label: `✨ 在项目「${projTitle}」中新开会话` }]
            : []),
          ...sessions.map((s) => ({
            value: s.id,
            label: `${s.runState === 'RUN_STATE_RUNNING' ? '[运行中] ' : ''}${s.title}`,
          })),
        ];
        if (selectOptions.length === 0) {
          return { kind: 'dispatcher', conversationId: '' };
        }
        const dlg = await openAppDialog({
          mode: 'confirm',
          title: title || `选择执行会话 · ${projTitle}`,
          message:
            message ||
            (canNewInProj
              ? `选择在项目「${projTitle}」中新开会话，或投递到当前活跃会话继续执行：`
              : `选择投递到项目「${projTitle}」的已有会话，或改用后台空间新开：`),
          select: {
            label: `项目「${projTitle}」会话`,
            value: selectOptions[0].value,
            options: selectOptions,
          },
          confirmText: '开始执行',
          altText: allowDispatcher ? '改用 taskboard/dispatcher 新开' : '',
          cancelText: '取消',
        });
        if (dlg.action === 'confirm') {
          const chosen = dlg.selectValue || selectOptions[0].value;
          if (chosen === DISPATCH_TARGET_PROJECT_NEW) {
            return { kind: 'project_new', conversationId: '' };
          }
          return { kind: 'project_session', conversationId: chosen };
        }
        if (dlg.action === 'alt') {
          return { kind: 'dispatcher', conversationId: '' };
        }
        return { kind: 'cancel', conversationId: '' };
      }

      async function dispatchTaskWithRouting({ taskId, workspacePath, targetSelection = '', forceAsk = false }) {
        const plan = forceAsk
          ? { kind: 'project_new', conversationId: '' }
          : resolveDispatchPlan(workspacePath, targetSelection);
        const explicitNew = String(targetSelection || '').trim() === DISPATCH_TARGET_PROJECT_NEW;

        if (plan.kind === 'project_session') {
          await callUiAction('dispatch_now', {
            taskId,
            targetConversationId: plan.conversationId,
          });
          const proj = getProjectMetaByWorkspace(workspacePath);
          const sessTitle = proj?.recentSessions?.find((s) => s.id === plan.conversationId)?.title;
          return {
            launched: true,
            toast: sessTitle ? `已投递至项目会话「${sessTitle}」` : `已投递至指定项目会话：${taskId}`,
          };
        }
        if (plan.kind === 'dispatcher') {
          await callUiAction('dispatch_now', { taskId });
          return { launched: true, toast: `已在 taskboard/dispatcher 启动执行：${taskId}` };
        }

        const effPrefs = getEffectiveProjectPrefs(workspacePath);
        const strategy = forceAsk ? 'ask' : explicitNew ? 'new' : effPrefs.projectSessionStrategy || 'new';
        const proj = getProjectMetaByWorkspace(workspacePath);
        const sessions = proj?.recentSessions || [];

        if (strategy === 'ask') {
          const choice = await chooseProjectSessionDialog({ workspacePath });
          if (choice.kind === 'cancel') return { launched: false, canceled: true, toast: '' };
          if (choice.kind === 'dispatcher') {
            await callUiAction('dispatch_now', { taskId });
            return { launched: true, toast: `已在 taskboard/dispatcher 启动执行：${taskId}` };
          }
          if (choice.kind === 'project_session' && choice.conversationId) {
            await callUiAction('dispatch_now', { taskId, targetConversationId: choice.conversationId });
            const sessTitle = sessions.find((s) => s.id === choice.conversationId)?.title;
            return {
              launched: true,
              toast: sessTitle ? `已投递至项目会话「${sessTitle}」` : `已投递至指定项目会话：${taskId}`,
            };
          }
        } else if (strategy === 'reuse_recent' && sessions.length > 0) {
          await callUiAction('dispatch_now', { taskId, targetConversationId: sessions[0].id });
          return { launched: true, toast: `已投递至项目会话「${sessions[0].title}」` };
        }

        const apiCreated = await tryCreateProjectNewConversation(taskId, workspacePath);
        if (apiCreated) return apiCreated;

        if (canHostCreateProjectConversation(workspacePath)) {
          const prep = await callUiAction('dispatch_now', { taskId, skipQueue: true });
          const ok = await launchBackgroundConversation(prep.dispatchPrompt);
          if (ok) {
            return {
              launched: true,
              toast: proj?.name ? `已在项目「${proj.name}」中新开会话执行：${taskId}` : `已在对应项目中新开会话执行：${taskId}`,
            };
          }
          return fallbackProjectDispatchWhenHostUnavailable(taskId, workspacePath, prep.dispatchPrompt);
        }
        return fallbackProjectDispatchWhenHostUnavailable(taskId, workspacePath, '');
      }

      /* =====================================================================
         Full GFM Markdown Engine (markdown-it + Built-in & External Extensions)
         ===================================================================== */
      const TaskboardMarkdown = (() => {
        const customFences = new Map();
        const postRenderHooks = [];
        const registeredPlugins = [];
        const BUILTIN_EXT_NAMES = [
          'GFM 表格 / 分割线 / H1–H6',
          'GitHub Alerts 提示块',
          '任务复选框列表',
          '代码块语言角标 · 复制 · Diff 高亮',
          '任务编号自动识别跳转',
        ];

        const ALERT_META = {
          note: { label: '说明 (Note)', icon: 'ℹ' },
          tip: { label: '提示 (Tip)', icon: '✦' },
          important: { label: '重要 (Important)', icon: '★' },
          warning: { label: '警告 (Warning)', icon: '▲' },
          caution: { label: '注意 (Caution)', icon: '!' },
        };

        function formatDiffCodeHtml(code) {
          return String(code || '')
            .replace(/\n$/, '')
            .split('\n')
            .map((line) => {
              let cls = 'md-diff-line';
              if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git') || line.startsWith('index ')) {
                cls += ' md-diff-meta';
              } else if (line.startsWith('@@')) {
                cls += ' md-diff-hunk';
              } else if (line.startsWith('+')) {
                cls += ' md-diff-add';
              } else if (line.startsWith('-')) {
                cls += ' md-diff-del';
              }
              return `<span class="${cls}">${esc(line)}</span>`;
            })
            .join('');
        }

        function createMdInstance() {
          if (typeof window.markdownit !== 'function') return null;
          const md = window.markdownit({
            html: false,
            linkify: true,
            typographer: false,
            breaks: false,
          });

          // Safe external links
          const defaultLinkOpen =
            md.renderer.rules.link_open ||
            ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));
          md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
            tokens[idx].attrSet('target', '_blank');
            tokens[idx].attrSet('rel', 'noopener noreferrer');
            return defaultLinkOpen(tokens, idx, options, env, self);
          };

          // Responsive table wrapper
          const defaultTableOpen =
            md.renderer.rules.table_open ||
            ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));
          const defaultTableClose =
            md.renderer.rules.table_close ||
            ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));
          md.renderer.rules.table_open = (tokens, idx, options, env, self) =>
            `<div class="md-table-wrap">${defaultTableOpen(tokens, idx, options, env, self)}`;
          md.renderer.rules.table_close = (tokens, idx, options, env, self) =>
            `${defaultTableClose(tokens, idx, options, env, self)}</div>`;

          // Built-in Ext: GitHub Alerts (> [!NOTE] / [!TIP] / [!IMPORTANT] / [!WARNING] / [!CAUTION])
          md.core.ruler.after('block', 'tb_github_alerts', (mdState) => {
            const tokens = mdState.tokens;
            for (let i = 0; i < tokens.length; i += 1) {
              if (tokens[i].type !== 'blockquote_open') continue;
              const openLevel = tokens[i].level;
              let closeIdx = -1;
              for (let j = i + 1; j < tokens.length; j += 1) {
                if (tokens[j].type === 'blockquote_close' && tokens[j].level === openLevel) {
                  closeIdx = j;
                  break;
                }
              }
              if (closeIdx < 0) continue;
              const firstInline = tokens[i + 2];
              if (tokens[i + 1]?.type !== 'paragraph_open' || firstInline?.type !== 'inline') continue;
              const m = String(firstInline.content || '').match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\n|[ \t]+|$)/i);
              if (!m) continue;
              const kind = m[1].toLowerCase();
              const meta = ALERT_META[kind] || ALERT_META.note;
              firstInline.content = firstInline.content.slice(m[0].length);
              const openHtml = new mdState.Token('html_block', '', 0);
              openHtml.content = `<div class="md-alert md-alert-${kind}"><div class="md-alert-title"><span>${meta.icon}</span><span>${esc(meta.label)}</span></div>\n`;
              const closeHtml = new mdState.Token('html_block', '', 0);
              closeHtml.content = '</div>\n';
              tokens[i] = openHtml;
              tokens[closeIdx] = closeHtml;
              if (!firstInline.content.trim() && tokens[i + 3]?.type === 'paragraph_close') {
                tokens.splice(i + 1, 3);
                closeIdx -= 3;
              }
            }
          });

          // Built-in Ext: Task Checkboxes (- [ ] / - [x])
          md.core.ruler.after('inline', 'tb_task_lists', (mdState) => {
            const tokens = mdState.tokens;
            for (let i = 2; i < tokens.length; i += 1) {
              if (
                tokens[i].type === 'inline' &&
                tokens[i - 1]?.type === 'paragraph_open' &&
                tokens[i - 2]?.type === 'list_item_open' &&
                Array.isArray(tokens[i].children) &&
                tokens[i].children.length > 0
              ) {
                const firstChild = tokens[i].children[0];
                if (firstChild.type !== 'text') continue;
                const m = firstChild.content.match(/^\[( |x|X)\]\s+/);
                if (!m) continue;
                const checked = m[1].toLowerCase() === 'x';
                firstChild.content = firstChild.content.slice(m[0].length);
                const chkTok = new mdState.Token('html_inline', '', 0);
                chkTok.content = `<span class="md-checkbox${checked ? ' is-checked' : ''}" aria-hidden="true">${checked ? '✓' : ''}</span>`;
                tokens[i].children.unshift(chkTok);
                tokens[i - 2].attrJoin('class', checked ? 'md-task-item md-task-done' : 'md-task-item');
                for (let k = i - 3; k >= 0; k -= 1) {
                  if (tokens[k].type === 'bullet_list_open' && tokens[k].level === tokens[i - 2].level - 1) {
                    tokens[k].attrJoin('class', 'md-task-list');
                    break;
                  }
                }
              }
            }
          });

          // Built-in Ext: Task ID Auto-Link (only matches known tasks in board)
          md.core.ruler.after('tb_task_lists', 'tb_task_refs', (mdState) => {
            const knownIds = new Set((state.tasks || []).map((t) => String(t.id)));
            if (state.activeTask?.id) knownIds.add(String(state.activeTask.id));
            if (knownIds.size === 0) return;
            const idRe = /\b([A-Z][A-Z0-9]{1,12}(?:-[A-Z0-9]{1,16})*-\d+)\b/g;

            for (const blockToken of mdState.tokens) {
              if (blockToken.type !== 'inline' || !Array.isArray(blockToken.children)) continue;
              let insideLink = 0;
              const nextChildren = [];
              for (const child of blockToken.children) {
                if (child.type === 'link_open') {
                  insideLink += 1;
                  nextChildren.push(child);
                  continue;
                }
                if (child.type === 'link_close') {
                  insideLink = Math.max(0, insideLink - 1);
                  nextChildren.push(child);
                  continue;
                }
                if (insideLink > 0 || child.type !== 'text' || !child.content.includes('-')) {
                  nextChildren.push(child);
                  continue;
                }
                idRe.lastIndex = 0;
                let lastIdx = 0;
                let match;
                let matchedAny = false;
                while ((match = idRe.exec(child.content)) !== null) {
                  const candidate = match[1];
                  if (!knownIds.has(candidate)) continue;
                  matchedAny = true;
                  if (match.index > lastIdx) {
                    const textTok = new mdState.Token('text', '', 0);
                    textTok.content = child.content.slice(lastIdx, match.index);
                    nextChildren.push(textTok);
                  }
                  const btnTok = new mdState.Token('html_inline', '', 0);
                  btnTok.content = `<button type="button" class="md-task-ref" data-open-task="${esc(candidate)}" title="点击查看任务 ${esc(candidate)}">${esc(candidate)}</button>`;
                  nextChildren.push(btnTok);
                  lastIdx = match.index + candidate.length;
                }
                if (!matchedAny) {
                  nextChildren.push(child);
                } else if (lastIdx < child.content.length) {
                  const tailTok = new mdState.Token('text', '', 0);
                  tailTok.content = child.content.slice(lastIdx);
                  nextChildren.push(tailTok);
                }
              }
              blockToken.children = nextChildren;
            }
          });

          // Built-in Ext: Enhanced Code Fence (Custom Fence Registry + Language Badge + Copy + Diff Highlight)
          md.renderer.rules.fence = (tokens, idx, options, env) => {
            const token = tokens[idx];
            const info = String(token.info || '').trim();
            const lang = info ? info.split(/\s+/)[0].toLowerCase() : '';
            const code = String(token.content || '');

            if (lang && customFences.has(lang)) {
              try {
                const customOut = customFences.get(lang)({ code, info, lang, esc, token, env });
                if (typeof customOut === 'string') return customOut;
              } catch (err) {
                console.error('[TaskboardMarkdown fence error]', lang, err);
              }
            }

            const isDiff = lang === 'diff' || lang === 'patch';
            const bodyHtml = isDiff ? formatDiffCodeHtml(code) : esc(code);
            const langLabel = lang || 'text';
            const codeClass = lang ? ` class="language-${esc(lang)}"` : '';
            return (
              `<div class="md-code-block">` +
              `<div class="md-code-head">` +
              `<span class="md-code-lang">${esc(langLabel)}</span>` +
              `<button type="button" class="md-code-copy-btn" data-md-copy-code="1">复制</button>` +
              `</div>` +
              `<pre><code${codeClass}>${bodyHtml}</code></pre>` +
              `</div>`
            );
          };

          return md;
        }

        const mdInstance = createMdInstance();

        function fallbackRender(src) {
          return src
            .split(/\r?\n\r?\n/)
            .map((p) => `<p>${esc(p).replace(/\r?\n/g, '<br>')}</p>`)
            .join('');
        }

        const api = {
          engine: mdInstance ? 'markdown-it' : 'fallback',
          md: mdInstance,
          use(plugin, ...opts) {
            if (!mdInstance || typeof plugin !== 'function') return api;
            mdInstance.use(plugin, ...opts);
            registeredPlugins.push(plugin.name || `plugin#${registeredPlugins.length + 1}`);
            return api;
          },
          registerFence(lang, handler) {
            const key = String(lang || '').trim().toLowerCase();
            if (key && typeof handler === 'function') {
              customFences.set(key, handler);
            }
            return api;
          },
          registerPostRender(fn) {
            if (typeof fn === 'function') postRenderHooks.push(fn);
            return api;
          },
          registerStyle(cssText) {
            const text = String(cssText || '').trim();
            if (!text) return api;
            const styleEl = document.createElement('style');
            styleEl.dataset.tbMdExtRuntime = '1';
            styleEl.textContent = text;
            document.head.appendChild(styleEl);
            return api;
          },
          render(rawText) {
            const src = String(rawText || '').trim();
            if (!src) {
              return '<span style="color:var(--ag-text-tertiary);">暂无内容（点击右上角「编辑」补充说明）</span>';
            }
            if (!mdInstance) return fallbackRender(src);
            try {
              return mdInstance.render(src);
            } catch (err) {
              console.error('[TaskboardMarkdown render error]', err);
              return fallbackRender(src);
            }
          },
          runPostRender(rootEl) {
            if (!rootEl || postRenderHooks.length === 0) return;
            for (const hook of postRenderHooks) {
              try {
                hook(rootEl);
              } catch (err) {
                console.error('[TaskboardMarkdown postRender error]', err);
              }
            }
          },
          getInfo() {
            const meta = window.__TB_MD_EXT_META__ || { engine: api.engine, dir: '', files: [] };
            const statuses = Array.isArray(window.__TB_EXTERNAL_MD_EXT_STATUS__) ? window.__TB_EXTERNAL_MD_EXT_STATUS__ : [];
            const statusByName = new Map(statuses.map((s) => [s.name, s]));
            const externalFiles = (meta.files || []).map((f) => {
              const st = statusByName.get(f.name);
              return {
                ...f,
                status: f.skipped ? 'skipped' : st?.status || 'loaded',
                error: f.skipped || st?.error || '',
              };
            });
            return {
              engine: api.engine,
              builtins: BUILTIN_EXT_NAMES,
              customFences: [...customFences.keys()],
              registeredPlugins: [...registeredPlugins],
              dir: meta.dir || '',
              externalFiles,
            };
          },
        };

        window.TaskboardMarkdown = api;
        return api;
      })();

      function renderMarkdownSafe(rawText) {
        return TaskboardMarkdown.render(rawText);
      }

      /* =====================================================================
         Clean Model + Per-Model Thinking Effort Helpers
         ===================================================================== */
      function getAgentModels() {
        return state.modelCatalog?.models?.length
          ? state.modelCatalog.models
          : FALLBACK_AGENT_MODELS;
      }

      function getEffortsForModel(modelVal) {
        const clean = String(modelVal || 'auto').trim();
        if (!clean || clean === 'auto' || clean === 'inherit') {
          return ['auto', 'low', 'medium', 'high', 'xhigh', 'max'];
        }
        const found = getAgentModels().find((m) => m.id === clean);
        if (found?.efforts?.length) return found.efforts;
        if (clean.includes('orchestrator')) return ['auto', 'medium', 'high'];
        if (clean.startsWith('claude-')) return ['auto', 'low', 'medium', 'high', 'max'];
        if (clean.startsWith('gemini-')) return ['auto', 'low', 'medium', 'high', 'xhigh'];
        return ['auto', 'low', 'medium', 'high', 'xhigh', 'max'];
      }

      function clampEffortForModel(modelVal, effortVal) {
        const supported = getEffortsForModel(modelVal);
        const eff = String(effortVal || 'auto').trim();
        return supported.includes(eff) ? eff : 'auto';
      }

      function getDefaultModelSelectValue() {
        const mName = String(state.preferences.defaultModelName || '').trim();
        return mName || 'auto';
      }

      function buildModelSelectOptionsHtml(selectedValue) {
        const rawVal = String(selectedValue || 'auto').replace(/^model:/, '').trim();
        const isAuto = !rawVal || rawVal === 'auto' || rawVal === 'inherit' || rawVal.startsWith('tier:');
        const effectiveVal = isAuto ? 'auto' : rawVal;
        const models = getAgentModels();

        let html = `<option value="auto" ${effectiveVal === 'auto' ? 'selected' : ''}>自动</option>`;
        const hasMatch = models.some((m) => m.id === effectiveVal);
        if (!isAuto && !hasMatch) {
          html += `<option value="${esc(effectiveVal)}" selected>${esc(effectiveVal)}</option>`;
        }
        for (const m of models) {
          html += `<option value="${esc(m.id)}" ${effectiveVal === m.id ? 'selected' : ''}>${esc(m.label)}</option>`;
        }
        return html;
      }

      function buildEffortSelectOptionsHtml(modelVal, selectedEffort) {
        const supported = getEffortsForModel(modelVal);
        const clamped = clampEffortForModel(modelVal, selectedEffort);
        return supported
          .map((eff) => {
            const label = EFFORT_LABELS[eff] || eff;
            return `<option value="${esc(eff)}" ${clamped === eff ? 'selected' : ''}>${esc(label)}</option>`;
          })
          .join('');
      }

      function renderModelPillHtml(t) {
        const label = t.modelDisplay || '自动';
        const isAuto = t.isAutoModel !== false && label === '自动';
        const tooltip = t.modelTooltip || (isAuto ? '自动（模型与思考强度由 Agent 自动决定）' : label);
        if (!isAuto) {
          return `<span class="tag tag-model-pinned" title="${esc(tooltip)}">${esc(label)}</span>`;
        }
        return `<span class="tag tag-model-auto" title="${esc(tooltip)}">自动</span>`;
      }

      function isTaskAwaitingPlan(t) {
        return Boolean(
          t && (t.awaitingPlanApproval || (t.status === 'review' && (t.hasPlan || t.planMarkdown) && !t.planApproved))
        );
      }

      function renderStatusPillHtml(statusKey, awaitingPlan = false) {
        if (statusKey === 'review' && awaitingPlan) {
          return `<span class="status-pill status-pill-plan_pending"><span class="status-dot dot-plan_pending"></span><span>方案待确认</span></span>`;
        }
        const label = STATUS_LABELS[statusKey] || statusKey;
        const dotClass = COLUMNS.find((c) => c.key === statusKey)?.dot || 'dot-pending';
        return `<span class="status-pill status-pill-${esc(statusKey)}"><span class="status-dot ${dotClass}"></span><span>${esc(label)}</span></span>`;
      }

      const TAG_PRESET_HEX = {
        purple: '#a78bfa',
        emerald: '#34d399',
        cyan: '#22d3ee',
        amber: '#fbbf24',
        blue: '#60a5fa',
        indigo: '#818cf8',
        rose: '#fb7185',
        slate: '#94a3b8',
      };

      function tagColorAttrs(rawColor) {
        const clean = String(rawColor || '').trim().toLowerCase();
        if (/^#[0-9a-f]{6}$/.test(clean)) {
          return { cls: 'dtag-custom', style: `--tb-tag-dot:${clean};`, hex: clean, value: clean };
        }
        const key = clean in TAG_PRESET_HEX ? clean : 'slate';
        return { cls: `dtag-${key}`, style: '', hex: TAG_PRESET_HEX[key], value: key };
      }

      function getTagColorKey(tagName) {
        const clean = String(tagName || '').trim().toLowerCase();
        if (!clean) return 'slate';
        const hit = (state.tagCatalog || []).find((x) => x.name.toLowerCase() === clean);
        if (hit && hit.color) return hit.color;
        return 'slate';
      }

      function renderDomainTagsHtml(tags, options = {}) {
        const list = Array.isArray(tags) ? tags.filter(Boolean) : [];
        if (list.length === 0) return '';
        const maxVisible = options.maxVisible ?? 3;
        const shown = maxVisible > 0 ? list.slice(0, maxVisible) : list;
        const extra = list.length - shown.length;
        const html = shown
          .map((tag) => {
            const c = tagColorAttrs(getTagColorKey(tag));
            return `<span class="dtag ${c.cls}" ${c.style ? `style="${c.style}"` : ''} title="领域标签：${esc(tag)}"><span class="dtag-dot"></span><span>${esc(tag)}</span></span>`;
          })
          .join('');
        if (extra > 0) {
          return `${html}<span class="dtag dtag-slate" title="${esc(list.join(' · '))}">+${extra}</span>`;
        }
        return html;
      }

      function renderTagPickerHtml(selectedTags, scope) {
        const current = Array.isArray(selectedTags) ? selectedTags : [];
        const selectedKeys = new Set(current.map((t) => t.toLowerCase()));
        const catalog = state.tagCatalog || [];
        const catalogKeys = new Set(catalog.map((x) => x.name.toLowerCase()));
        const extras = current.filter((t) => !catalogKeys.has(t.toLowerCase())).map((name) => ({ name, color: 'slate' }));
        const allOptions = [...catalog, ...extras];
        return `
          <div class="tag-picker-pills">
            ${allOptions
              .map((item) => {
                const isActive = selectedKeys.has(item.name.toLowerCase());
                const c = tagColorAttrs(item.color);
                return `<button type="button" class="dtag ${c.cls} tag-picker-pill ${isActive ? 'active' : ''}" ${c.style ? `style="${c.style}"` : ''} data-tag-toggle-scope="${esc(scope)}" data-tag-name="${esc(item.name)}" title="${isActive ? '点击取消该标签' : '点击选中该标签'}"><span class="dtag-dot"></span><span>${esc(item.name)}</span></button>`;
              })
              .join('')}
          </div>
          <div class="tag-add-row">
            <input id="${esc(scope)}CustomTagInput" type="text" class="ag-input" style="flex:1;height:30px;font-size:12.5px;" maxlength="16" placeholder="输入自定义标签，回车添加…" />
            <button type="button" class="btn btn-xs btn-outline" id="${esc(scope)}AddTagBtn">添加</button>
          </div>
        `;
      }

      function toggleTagInList(list, rawName) {
        const clean = String(rawName || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 16);
        if (!clean) return list || [];
        const cur = Array.isArray(list) ? [...list] : [];
        const key = clean.toLowerCase();
        const idx = cur.findIndex((t) => t.toLowerCase() === key);
        if (idx >= 0) {
          cur.splice(idx, 1);
          return cur;
        }
        if (cur.length >= 6) {
          showToast('单张任务卡片最多添加 6 个标签');
          return cur;
        }
        cur.push(clean);
        return cur;
      }

      function addTagToList(list, rawName) {
        const clean = String(rawName || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 16);
        if (!clean) return list || [];
        const cur = Array.isArray(list) ? [...list] : [];
        const key = clean.toLowerCase();
        if (cur.some((t) => t.toLowerCase() === key)) return cur;
        if (cur.length >= 6) {
          showToast('单张任务卡片最多添加 6 个标签');
          return cur;
        }
        cur.push(clean);
        return cur;
      }

      function buildCronSelectOptionsHtml(cronExpr) {
        const cur = String(cronExpr || '').trim();
        const isPreset = CRON_PRESETS.some((p) => p.val === cur);
        let html = CRON_PRESETS.map(
          (p) => `<option value="${esc(p.val)}" ${cur === p.val ? 'selected' : ''}>${esc(p.label)}</option>`
        ).join('');
        if (cur && !isPreset) {
          html += `<option value="${esc(cur)}" selected>自定义 (${esc(cur)})</option>`;
        }
        html += `<option value="__CUSTOM_CRON__">自定义 Cron 表达式…</option>`;
        return html;
      }

      /* =====================================================================
         Collapsed Columns & Filtering
         ===================================================================== */
      function getCollapsedSet() {
        const validKeys = new Set(COLUMNS.map((c) => c.key));
        const set = new Set(
          (Array.isArray(state.preferences.collapsedColumns) ? state.preferences.collapsedColumns : []).filter((k) =>
            validKeys.has(k)
          )
        );
        if (state.preferences.collapseDone) set.add('done');
        return set;
      }

      async function toggleColumnCollapse(colKey) {
        const set = getCollapsedSet();
        if (set.has(colKey)) {
          set.delete(colKey);
        } else {
          if (set.size >= COLUMNS.length - 1) {
            showToast('至少需要保留一列展开');
            return;
          }
          set.add(colKey);
        }
        const collapsedColumns = [...set];
        const patch = {
          collapsedColumns,
          collapseDone: set.has('done'),
        };
        state.preferences = { ...state.preferences, ...patch };
        renderBoardOrSettings(true);
        try {
          await callUiAction('save_preferences', patch);
        } catch {}
      }

      const PRIORITY_RANK = { urgent: 0, normal: 1, low: 2 };
      const STATUS_RANK = Object.fromEntries(COLUMNS.map((c, idx) => [c.key, idx]));

      function compareTaskIdsNatural(aId, bId) {
        return String(aId || '').localeCompare(String(bId || ''), undefined, { numeric: true, sensitivity: 'base' });
      }

      function sortTasksList(list, mode) {
        const sortMode = mode || 'priority_updated';
        return [...list].sort((a, b) => {
          const aUpd = Number(a.updatedAt || 0);
          const bUpd = Number(b.updatedAt || 0);
          const aCre = Number(a.createdAt || aUpd || 0);
          const bCre = Number(b.createdAt || bUpd || 0);
          const aPrio = PRIORITY_RANK[a.priority] ?? 1;
          const bPrio = PRIORITY_RANK[b.priority] ?? 1;
          if (sortMode === 'updated_desc') return bUpd - aUpd || compareTaskIdsNatural(a.id, b.id);
          if (sortMode === 'updated_asc') return aUpd - bUpd || compareTaskIdsNatural(a.id, b.id);
          if (sortMode === 'created_desc') return bCre - aCre || compareTaskIdsNatural(b.id, a.id);
          if (sortMode === 'created_asc') return aCre - bCre || compareTaskIdsNatural(a.id, b.id);
          if (sortMode === 'id_asc') return compareTaskIdsNatural(a.id, b.id);
          if (sortMode === 'id_desc') return compareTaskIdsNatural(b.id, a.id);
          if (sortMode === 'status_asc') {
            return (STATUS_RANK[a.status] ?? 99) - (STATUS_RANK[b.status] ?? 99) || aPrio - bPrio || bUpd - aUpd;
          }
          // Default: priority_updated
          return aPrio - bPrio || bUpd - aUpd || compareTaskIdsNatural(a.id, b.id);
        });
      }

      async function setBoardSortBy(nextMode) {
        const mode = String(nextMode || 'priority_updated');
        state.sortBy = mode;
        state.preferences = { ...state.preferences, sortBy: mode };
        renderBoardOrSettings(false);
        try {
          await callUiAction('save_preferences', { sortBy: mode });
        } catch {}
      }

      function currentRows() {
        return state.layout === 'overview' && state.overviewTasks ? state.overviewTasks : state.tasks;
      }

      function getProjectScopedTasks() {
        return currentRows().filter((t) => {
          if (state.selectedProject !== '__ALL__' && t.workspacePath !== state.selectedProject) {
            return false;
          }
          return true;
        });
      }

      function getKnownModulesForWorkspace(workspacePath = '') {
        const seen = new Set();
        const list = [];
        for (const t of currentRows() || []) {
          if (workspacePath && workspacePath !== '__ALL__' && t.workspacePath !== workspacePath) continue;
          const m = String(t.module || '').trim();
          if (!m) continue;
          const k = m.toLowerCase();
          if (!seen.has(k)) {
            seen.add(k);
            list.push(m);
          }
        }
        return list.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
      }

      function getFilteredTasks() {
        const q = state.searchQuery.trim().toLowerCase();
        const filtered = currentRows().filter((t) => {
          if (state.selectedProject !== '__ALL__' && t.workspacePath !== state.selectedProject) {
            return false;
          }
          if (state.priorityFilter && t.priority !== state.priorityFilter) {
            return false;
          }
          if (state.moduleFilter) {
            const modVal = String(t.module || '').trim();
            if (state.moduleFilter === '__UNASSIGNED__') {
              if (modVal) return false;
            } else if (modVal.toLowerCase() !== state.moduleFilter.toLowerCase()) {
              return false;
            }
          }
          if (state.tagFilter) {
            const targetKey = state.tagFilter.toLowerCase();
            if (!(t.tags || []).some((tag) => tag.toLowerCase() === targetKey)) return false;
          }
          if (state.humanOnly && !t.waitingHuman) {
            return false;
          }
          if (q) {
            const hay = `${t.id} ${t.module || ''} ${t.title} ${(t.tags || []).join(' ')} ${t.projectName} ${t.modelDisplay || ''} ${t.specPath || ''} ${t.externalSourceId || ''} ${t.externalKey || ''}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });
        return sortTasksList(filtered, state.sortBy);
      }

