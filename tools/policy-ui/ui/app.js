// Tri-Bridge Policy Manager — CC Switch Minimalist Neutral UI Controller.
// Zero external dependencies, strict CSP compliant (no inline event handlers).

const I18N = {
  zh: {
    docTitle: 'Tri-Bridge Policy · 跨项目互联管理',
    views: {
      groups: { title: '跨项目互通组', sub: '同项目默认互通 · 跨项目按组放行' },
      matrix: { title: '连通总览', sub: '实时推演任意两个目录的通信权限' },
      workspace: { title: '工作区与黑名单', sub: '放行总工作区目录或管理最高优先级禁止列表' },
      cli: { title: 'AI 弹窗命令', sub: '多端 AI 无需额外 MCP，一行命令触发原生确认弹窗' },
      backups: { title: '备份与回滚', sub: '每次写入自动存档，随时预览差异并一键回滚' },
    },
    navSecCross: '跨项目互联',
    navSecSys: '目录与系统',
    themeDark: '深色',
    themeLight: '浅色',
    dirtyPill: '有未保存更改',
    discard: '撤销',
    save: '保存生效',
    newGroup: '新建互通组',
    searchGroupsPh: '搜索互通组内的项目名称或目录路径...',
    pairCheckTitle: '快速检测：任意两项目之间能否互通',
    connSearchPh: '筛选项目...',
    wsBoxTitle: '目录放行与禁止黑名单',
    wsBoxSub: '将代码总目录（如 E:\\AI_Coding）设为「总工作区」，其下所有子项目即可默认同项目自动互联。',
    addParent: '+ 选择总工作区',
    addProject: '+ 选择单项目放行',
    addDeny: '+ 添加禁止目录',
    manualPh: '或粘贴绝对路径，如 E:\\Projects\\Demo',
    addDraft: '加入草稿',
    grantsHeading: '已放行目录 (grants)',
    deniesHeading: '禁止黑名单 (denies · 最高优先级拦截)',
    cliBoxTitle: '多端 AI 原生弹窗改组（零额外 MCP、零后台常驻）',
    cliBoxSub: 'Antigravity、Codex、Grok Build、Claude 在您的指挥下运行以下任意一行命令，屏幕正中会立刻弹出 Windows 授权确认框（拒绝 --yes / --force，默认焦点在「拒绝」），仅在您亲手点击「允许并生效」后才自动备份并原子写入 projects.json。',
    cliTermTitle: 'CLI 调用示例（Windows PowerShell / CMD）',
    copyAll: '复制全部命令',
    policyPathTitle: '当前策略文件路径',
    backupBoxTitle: '自动备份快照与一键回滚',
    backupBoxSub: '每次保存或弹窗批准前都会自动存档至 backups/；回滚前同样会先备份当前状态。',
    refreshList: '刷新列表',
    close: '关闭',
    cancel: '取消',
    kpiGroupsTitle: '跨项目互通组',
    kpiGroupsSub: '组内不同目录可多端互发',
    kpiPairsTitle: '生效互通对',
    kpiPairsSub: '当前可跨项目通信的项目对',
    kpiHealthTitle: '目录绑定状态',
    kpiHealthOk: (n) => `全部 ${n} 项正常`,
    kpiHealthWarn: (n) => `${n} 项漂移/缺失（点此查看处理）`,
    healthy: '健康',
    goFix: '去处理',
    groupName: (n) => `互通组 #${n}`,
    needMore: (n) => `再加 ${n} 个目录`,
    dirsConnected: (n) => `${n} 目录互通`,
    hasIssue: '有异常目录',
    deleteGroup: '删除组',
    fix: '修复',
    remove: '移出',
    pickAddFolder: '+ 选择文件夹加入',
    quickAddExisting: '或从已有目录快速加入...',
    emptyGroupsTitle: '尚未建立跨项目互通组',
    emptyGroupsBody: '同一个项目目录内默认自动互通；当需要让 2 个或多个不同文件夹的项目互相发消息时，新建一个组把它们放进去即可。',
    emptyGroupsBtn: '+ 新建第一个互通组',
    noMatchTitle: '没有匹配的互通组或目录',
    noMatchBody: (n) => `换一个关键词试试，或清空搜索框查看全部 ${n} 个互通组。`,
    connAllow: (l) => `可互通 · ${l}`,
    connBlock: (l) => `不可互通 · ${l}`,
    connHealthyPill: '目录正常 · 同项目默认互通',
    connPeersTitle: (n) => `可跨项目互通的目录 (${n})`,
    connNoPeers: '当前未与任何其他目录跨项目互通（完全隔离，仅限同项目内多端协作）。',
    connSameRepoTitle: '同 Git 仓库（Worktree 自动同项目互通）',
    connSameRepoBadge: '同仓库',
    rebindOneClick: '一键重绑',
    removeOldEntry: '移除旧条目',
    parentTag: '总工作区',
    projectTag: '单项目',
    okTag: '正常',
    driftedTag: '身份漂移',
    deniedTag: '已禁止',
    rebindBtn: '重绑',
    delBtn: '移除',
    unblockBtn: '解除',
    previewRollback: '预览并回滚',
    saveModalTitle: '确认保存跨项目互联配置',
    saveConfirm: '确认保存并生效',
    rollbackModalTitle: '确认回滚到历史备份',
    rollbackConfirm: '确认回滚',
    jsonDiffSummary: '展开查看底层 JSON 差异（可选）',
    backupNotice: '保存前将自动备份旧版 projects.json 到 backups/，再执行原子写入。',
    bsTitle: '跨端建会话请求开关（auto_start_cards）',
    bsSub: '允许已授权的 Codex 会话通过 check_session_ticket 向 Claude 发起一键建会话请求（claude-review-companion 依赖此开关）。独立保存在 bridge-settings.json，不修改 projects.json，不迁移 allow_all_git。',
    bsOnOwned: '已开启 · bridge-settings.json',
    bsOffOwned: '已关闭 · bridge-settings.json',
    bsOnLegacy: '已开启 · 兼容读旧 LocalCardBridge（建议点右侧接管）',
    bsOffLegacy: '已关闭 · 兼容读旧 LocalCardBridge',
    bsNone: '未配置（默认关闭）',
    bsBtnEnable: '开启并保存',
    bsBtnDisable: '关闭开关',
    bsBtnTakeover: '接管到 bridge-settings.json',
    bsSavedOn: '已开启跨端建会话请求，并保存到 bridge-settings.json',
    bsSavedOff: '已关闭跨端建会话请求，并保存到 bridge-settings.json',
    updateBoxTitle: '版本与 Git 自动更新',
    updateIdle: '通过 Git 检查 GitHub（origin/main）最新提交；仅在您点击确认后执行快进更新并同步插件。',
    updateChecking: '正在从 GitHub（git fetch origin main）检查更新...',
    updateUpToDate: (v, c) => `当前已是最新版本（v${v}${c ? ` · ${c}` : ''}）。`,
    updateGitAvailable: (n, cur, remote) => `检测到 GitHub 有 ${n} 条新提交（本地 ${cur} → 远程 ${remote}），点击右侧「通过 Git 立即更新」。`,
    updateGitBlocked: (n, reason) => `检测到 ${n} 条新提交，但暂时无法自动拉取：${reason}`,
    updateAvailable: (cur, latest) => `发现新版本 v${latest}（当前 v${cur}），点击右侧一键从 GitHub 更新。`,
    updateApplying: '正在拉取最新版本并更新本地文件...',
    updateApplied: (a, b, targets) => `更新完成（${a} → ${b}）${targets.length ? `，已同步：${targets.join(' / ')}` : ''}。重新打开或刷新窗口即可生效。`,
    updateFailed: (msg) => `检查或更新失败：${msg}`,
    updateBtnCheck: '检查更新',
    updateBtnApply: '一键立即更新',
    updateBtnDownload: 'GitHub Releases',
    updateModalTitle: '确认从 GitHub 拉取更新',
    updateModalConfirm: '确认更新',
  },
  en: {
    docTitle: 'Tri-Bridge Policy · Cross-Project Manager',
    views: {
      groups: { title: 'Communication Groups', sub: 'Same-project auto-allowed · Cross-project by group' },
      matrix: { title: 'Connectivity', sub: 'Inspect live reachability between any two directories' },
      workspace: { title: 'Workspaces & Denies', sub: 'Authorize parent workspaces or block directories' },
      cli: { title: 'AI Popup CLI', sub: '1-line command with mandatory native Windows confirmation' },
      backups: { title: 'Backups & Rollback', sub: 'Automatic snapshot before every write with 1-click rollback' },
    },
    navSecCross: 'Cross-Project',
    navSecSys: 'Directories & System',
    themeDark: 'Dark',
    themeLight: 'Light',
    dirtyPill: 'Unsaved changes',
    discard: 'Discard',
    save: 'Save & Apply',
    newGroup: 'New Group',
    searchGroupsPh: 'Search groups, project names, or paths...',
    pairCheckTitle: 'Quick Check: Can two projects message each other?',
    connSearchPh: 'Filter projects...',
    wsBoxTitle: 'Authorized Directories & Deny List',
    wsBoxSub: 'Add a parent workspace (e.g. E:\\AI_Coding) so all projects inside can communicate same-project automatically.',
    addParent: '+ Add Parent Workspace',
    addProject: '+ Add Single Project',
    addDeny: '+ Add Denied Directory',
    manualPh: 'Or paste an absolute path, e.g. E:\\Projects\\Demo',
    addDraft: 'Add to Draft',
    grantsHeading: 'Authorized Directories (grants)',
    deniesHeading: 'Deny List (denies · highest priority)',
    cliBoxTitle: 'AI Native Confirmation Popup CLI (Zero Extra MCP, Zero Tray)',
    cliBoxSub: 'Antigravity, Codex, Grok Build, and Claude can run a 1-line command to request a group update. A TopMost Windows dialog always appears (no --yes/--force bypass; Reject focused by default) and writes projects.json only after you click Allow.',
    cliTermTitle: 'CLI Examples (Windows PowerShell / CMD)',
    copyAll: 'Copy Commands',
    policyPathTitle: 'Active Policy File Path',
    backupBoxTitle: 'Automatic Backups & 1-Click Rollback',
    backupBoxSub: 'Every save or popup approval automatically snapshots projects.json under backups/.',
    refreshList: 'Refresh',
    close: 'Close',
    cancel: 'Cancel',
    kpiGroupsTitle: 'Groups',
    kpiGroupsSub: 'Cross-project collaboration groups',
    kpiPairsTitle: 'Active Pairs',
    kpiPairsSub: 'Reachable cross-project pairs',
    kpiHealthTitle: 'Directory Bindings',
    kpiHealthOk: (n) => `All ${n} entries healthy`,
    kpiHealthWarn: (n) => `${n} drifted/missing (click to fix)`,
    healthy: 'Healthy',
    goFix: 'Inspect',
    groupName: (n) => `Group #${n}`,
    needMore: (n) => `Add ${n} more folder(s)`,
    dirsConnected: (n) => `${n} linked`,
    hasIssue: 'Needs attention',
    deleteGroup: 'Delete',
    fix: 'Fix',
    remove: 'Remove',
    pickAddFolder: '+ Add Folder',
    quickAddExisting: 'Or add an existing authorized project...',
    emptyGroupsTitle: 'No cross-project groups yet',
    emptyGroupsBody: 'Sessions inside the same project can already talk automatically. Create a group to let 2 or more different folders message across projects.',
    emptyGroupsBtn: '+ Create First Group',
    noMatchTitle: 'No matching groups or folders',
    noMatchBody: (n) => `Try another keyword or clear search to see all ${n} groups.`,
    connAllow: (l) => `Allowed · ${l}`,
    connBlock: (l) => `Blocked · ${l}`,
    connHealthyPill: 'Healthy · Same-project allowed',
    connPeersTitle: (n) => `Reachable Cross-Project Peers (${n})`,
    connNoPeers: 'Isolated from other projects (same-project messaging only).',
    connSameRepoTitle: 'Same Git Repository (Worktrees share same-project scope)',
    connSameRepoBadge: 'Same Repo',
    rebindOneClick: 'Rebind Identity',
    removeOldEntry: 'Remove Stale Entry',
    parentTag: 'Workspace',
    projectTag: 'Project',
    okTag: 'Healthy',
    driftedTag: 'Drifted',
    deniedTag: 'Denied',
    rebindBtn: 'Rebind',
    delBtn: 'Remove',
    unblockBtn: 'Unblock',
    previewRollback: 'Preview & Rollback',
    saveModalTitle: 'Confirm Policy Changes',
    saveConfirm: 'Save & Apply',
    rollbackModalTitle: 'Confirm Backup Rollback',
    rollbackConfirm: 'Rollback Now',
    jsonDiffSummary: 'Show raw JSON diff (optional)',
    backupNotice: 'Previous projects.json will be backed up to backups/ before atomic replacement.',
    bsTitle: 'Cross-Session Start Requests (auto_start_cards)',
    bsSub: 'Allow authorized Codex sessions to request one-click Claude sessions via check_session_ticket (used by claude-review-companion). Stored separately in bridge-settings.json without touching projects.json or migrating allow_all_git.',
    bsOnOwned: 'Enabled · bridge-settings.json',
    bsOffOwned: 'Disabled · bridge-settings.json',
    bsOnLegacy: 'Enabled · legacy LocalCardBridge fallback (click to take over)',
    bsOffLegacy: 'Disabled · legacy LocalCardBridge fallback',
    bsNone: 'Not configured (off by default)',
    bsBtnEnable: 'Enable & Save',
    bsBtnDisable: 'Disable',
    bsBtnTakeover: 'Take Over to bridge-settings.json',
    bsSavedOn: 'Enabled session start requests in bridge-settings.json',
    bsSavedOff: 'Disabled session start requests in bridge-settings.json',
    updateBoxTitle: 'Version & Git Auto-Update',
    updateIdle: 'Checks GitHub (origin/main) via Git; fast-forwards and syncs installed bridge runtimes only after you confirm.',
    updateChecking: 'Fetching origin/main from GitHub...',
    updateUpToDate: (v, c) => `You are up to date (v${v}${c ? ` · ${c}` : ''}).`,
    updateGitAvailable: (n, cur, remote) => `${n} new commit(s) available on origin/main (${cur} -> ${remote}). Click Update via Git to apply.`,
    updateGitBlocked: (n, reason) => `${n} new commit(s) found, but Git auto-update is blocked: ${reason}`,
    updateAvailable: (cur, latest) => `New release v${latest} available (current v${cur}). Click Update Now to install from GitHub.`,
    updateApplying: 'Downloading and applying latest update...',
    updateApplied: (a, b, targets) => `Updated (${a} -> ${b})${targets.length ? `, synced: ${targets.join(', ')}` : ''}. Reload or reopen window to apply.`,
    updateFailed: (msg) => `Update check/apply failed: ${msg}`,
    updateBtnCheck: 'Check Updates',
    updateBtnApply: 'Update Now',
    updateBtnDownload: 'GitHub Releases',
    updateModalTitle: 'Confirm GitHub Update',
    updateModalConfirm: 'Update Now',
  },
};

const state = {
  session: null,
  bridgeSettings: null,
  exists: false,
  savedRevision: null,
  savedPolicy: null,
  draftPolicy: null,
  inspected: null,
  bytes: 0,
  dirty: false,
  backups: [],
  activeView: 'groups',
  query: '',
  connQuery: '',
  selectedConnKey: null,
  dark: localStorage.getItem('tbpm_theme') === 'dark',
  lang: localStorage.getItem('tbpm_lang') || (navigator.language?.toLowerCase().startsWith('zh') ? 'zh' : 'en'),
};

const t = () => I18N[state.lang] || I18N.zh;

const $ = (id) => document.getElementById(id);

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();
}

function baseName(p) {
  const clean = String(p || '').replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

function shortParentPath(p) {
  const clean = String(p || '').replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return clean;
  return `${parts[parts.length - 2]}\\${parts[parts.length - 1]}`;
}

function toast(message, kind = 'ok') {
  const stack = $('toastStack');
  const el = document.createElement('div');
  el.className = `cc-toast ${kind}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

function applyTheme(isDark) {
  state.dark = Boolean(isDark);
  localStorage.setItem('tbpm_theme', state.dark ? 'dark' : 'light');
  if (state.dark) {
    document.body.setAttribute('theme-mode', 'dark');
  } else {
    document.body.removeAttribute('theme-mode');
  }
  $('themeIconSun').classList.toggle('hidden', !state.dark);
  $('themeIconMoon').classList.toggle('hidden', state.dark);
  $('themeLabel').textContent = state.dark ? t().themeLight : t().themeDark;
}

function applyLanguage(lang) {
  state.lang = lang === 'en' ? 'en' : 'zh';
  localStorage.setItem('tbpm_lang', state.lang);
  document.documentElement.lang = state.lang === 'en' ? 'en' : 'zh-CN';
  const L = t();
  document.title = L.docTitle;
  $('langLabel').textContent = state.lang === 'zh' ? 'EN' : '中文';
  $('themeLabel').textContent = state.dark ? L.themeLight : L.themeDark;
  $('navSecCross').textContent = L.navSecCross;
  $('navSecSys').textContent = L.navSecSys;
  $('navTextGroups').textContent = L.views.groups.title;
  $('navTextMatrix').textContent = L.views.matrix.title;
  $('navTextWorkspace').textContent = L.views.workspace.title;
  $('navTextCli').textContent = L.views.cli.title;
  $('navTextBackups').textContent = L.views.backups.title;
  $('dirtyPill').textContent = L.dirtyPill;
  $('btnDiscard').textContent = L.discard;
  $('btnSave').textContent = L.save;
  $('btnHeaderNewGroup').querySelector('span').textContent = L.newGroup;
  $('groupSearchInput').placeholder = L.searchGroupsPh;
  $('pairCheckTitle').textContent = L.pairCheckTitle;
  $('connSearchInput').placeholder = L.connSearchPh;
  $('wsBoxTitle').textContent = L.wsBoxTitle;
  $('wsBoxSub').textContent = L.wsBoxSub;
  $('bsTitle').textContent = L.bsTitle;
  $('bsSub').textContent = L.bsSub;
  $('btnAddParentWorkspace').textContent = L.addParent;
  $('btnAddSingleProject').textContent = L.addProject;
  $('btnAddDenyDir').textContent = L.addDeny;
  $('manualPathInput').placeholder = L.manualPh;
  $('btnAddManualPath').textContent = L.addDraft;
  $('grantsHeading').textContent = L.grantsHeading;
  $('deniesHeading').textContent = L.deniesHeading;
  $('cliBoxTitle').textContent = L.cliBoxTitle;
  $('cliBoxSub').textContent = L.cliBoxSub;
  $('cliTermTitle').textContent = L.cliTermTitle;
  $('btnCopyCliCmd').textContent = L.copyAll;
  $('policyPathTitle').textContent = L.policyPathTitle;
  $('backupBoxTitle').textContent = L.backupBoxTitle;
  $('backupBoxSub').textContent = L.backupBoxSub;
  $('btnRefreshBackups').textContent = L.refreshList;
  if ($('updateBoxTitle')) $('updateBoxTitle').textContent = L.updateBoxTitle;
  if ($('btnCheckUpdate')) $('btnCheckUpdate').textContent = L.updateBtnCheck;
  if ($('btnApplyGitUpdate')) $('btnApplyGitUpdate').textContent = L.updateBtnApply;
  if ($('btnOpenRelease')) $('btnOpenRelease').textContent = L.updateBtnDownload;
  if ($('updateStatusLine') && !$('updateStatusLine').dataset.checked) {
    $('updateStatusLine').textContent = L.updateIdle;
  }
  $('btnCloseModal').textContent = L.close;
  switchView(state.activeView);
  if (state.draftPolicy) renderAll();
}

async function api(url, { method = 'GET', body = null } = {}) {
  const headers = {};
  if (method !== 'GET') {
    headers['Content-Type'] = 'application/json';
    if (state.session?.csrfToken) headers['X-CSRF-Token'] = state.session.csrfToken;
  }
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `请求失败 (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function setDirty(flag) {
  state.dirty = Boolean(flag);
  $('dirtyPill').classList.toggle('hidden', !state.dirty);
  $('btnDiscard').classList.toggle('hidden', !state.dirty);
  $('btnSave').classList.toggle('hidden', !state.dirty);
}

async function syncDraftInspection() {
  if (!state.draftPolicy) return;
  try {
    const res = await api('/api/policy/preview-diff', {
      method: 'POST',
      body: { policy: state.draftPolicy },
    });
    state.inspected = res.inspected;
    state.bytes = res.bytes;
    setDirty(res.diff.hasChanges || !state.exists);
  } catch (error) {
    toast(`配置校验提示：${error.message}`, 'warn');
  }
  renderAll();
}

async function loadAll({ preserveDraft = false } = {}) {
  const session = await api('/api/session');
  state.session = session;
  const [policyData, backupsData, bridgeSettingsData] = await Promise.all([
    api('/api/policy'),
    api('/api/backups'),
    api('/api/bridge-settings'),
  ]);
  state.bridgeSettings = bridgeSettingsData;

  state.exists = policyData.exists;
  state.savedRevision = policyData.revision;
  state.savedPolicy = policyData.policy;
  if (!preserveDraft || !state.dirty) {
    state.draftPolicy = structuredClone(policyData.policy);
    state.inspected = policyData.inspected;
    state.bytes = policyData.bytes;
    setDirty(false);
  }
  state.backups = backupsData.backups || [];
  renderAll();
}

function switchView(view) {
  state.activeView = view;
  const meta = t().views[view] || t().views.groups;
  $('pageTitle').textContent = meta.title;
  $('pageSub').textContent = meta.sub;
  $('btnHeaderNewGroup').classList.toggle('hidden', view !== 'groups');

  document.querySelectorAll('.cc-nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });
  document.querySelectorAll('.cc-view').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${view}`);
  });
}

// === RENDERING ===

function renderChrome() {
  const ver = state.draftPolicy?.version ?? 2;
  const groupsCount = ver === 2 ? (state.draftPolicy?.communicationGroups?.length || 0) : 0;
  const pairsCount = state.inspected?.summary?.activeCrossProjectPairs || 0;
  const entriesCount = (state.draftPolicy?.grants?.length || 0) + (state.draftPolicy?.denies?.length || 0);
  const drifted = state.inspected?.summary?.driftedGrants || 0;

  $('navGroupsCount').textContent = String(groupsCount);
  $('navPairsCount').textContent = String(pairsCount);
  $('navEntriesCount').textContent = String(entriesCount);
  $('navBackupsCount').textContent = String(state.backups.length);
  $('navDriftDot').classList.toggle('hidden', drifted === 0);

  $('v1Banner').classList.toggle('hidden', ver !== 1);
  $('missingFileBanner').classList.toggle('hidden', state.exists);
}

function renderGroupsView() {
  const summary = state.inspected?.summary || {
    groupCount: 0,
    activeCrossProjectPairs: 0,
    healthyGrants: 0,
    driftedGrants: 0,
    missingGrants: 0,
    grantCount: 0,
  };
  const issues = summary.driftedGrants + summary.missingGrants;

  const L = t();
  $('summaryStrip').innerHTML = `
    <div class="cc-card ${summary.groupCount > 0 ? 'online' : ''}">
      <div class="cc-card-meta">
        <div class="cc-card-title">${L.kpiGroupsTitle}</div>
        <div class="cc-card-sub">${L.kpiGroupsSub}</div>
      </div>
      <div class="cc-kpi-num">${summary.groupCount}</div>
    </div>
    <div class="cc-card">
      <div class="cc-card-meta">
        <div class="cc-card-title">${L.kpiPairsTitle}</div>
        <div class="cc-card-sub">${L.kpiPairsSub}</div>
      </div>
      <div class="cc-kpi-num">${summary.activeCrossProjectPairs}</div>
    </div>
    <div id="kpiHealthCard" class="cc-card cc-card-clickable">
      <div class="cc-card-meta">
        <div class="cc-card-title">${L.kpiHealthTitle}</div>
        <div class="cc-card-sub">${issues === 0 ? L.kpiHealthOk(summary.healthyGrants) : L.kpiHealthWarn(issues)}</div>
      </div>
      <span class="cc-pill ${issues === 0 ? 'online' : 'amber'}">
        <span class="status-dot ${issues === 0 ? 'online' : 'connecting'}"></span>
        ${issues === 0 ? L.healthy : L.goFix}
      </span>
    </div>
  `;
  $('kpiHealthCard')?.addEventListener('click', () => switchView('workspace'));

  const container = $('groupsContainer');
  if (state.draftPolicy?.version !== 2) {
    container.innerHTML = `<div class="cc-empty"><h3>v1 Policy</h3><p>Upgrade to v2 draft above to manage communication groups.</p></div>`;
    return;
  }

  const allGroups = state.inspected?.groups || [];
  const q = state.query.trim().toLowerCase();
  const filtered = allGroups.filter((g) => {
    if (!q) return true;
    return (
      L.groupName(g.index + 1).toLowerCase().includes(q) ||
      g.members.some((m) => m.displayName.toLowerCase().includes(q) || m.path.toLowerCase().includes(q))
    );
  });

  if (allGroups.length === 0) {
    container.innerHTML = `
      <div class="cc-empty">
        <h3>${L.emptyGroupsTitle}</h3>
        <p>${L.emptyGroupsBody}</p>
        <button id="btnEmptyCreate" class="cc-btn primary" type="button">${L.emptyGroupsBtn}</button>
      </div>
    `;
    $('btnEmptyCreate').addEventListener('click', createNewGroup);
    return;
  }

  if (filtered.length === 0) {
    container.innerHTML = `<div class="cc-empty"><h3>${L.noMatchTitle}</h3><p>${L.noMatchBody(allGroups.length)}</p></div>`;
    return;
  }

  const existingProjectGrants = (state.draftPolicy.grants || []).filter((g) => g.kind === 'project');
  container.innerHTML = '';

  filtered.forEach((group) => {
    const card = document.createElement('div');
    card.className = 'cc-group-card';

    const pillHtml =
      group.members.length < 2
        ? `<span class="cc-pill">${L.needMore(2 - group.members.length)}</span>`
        : group.warnings.length === 0
          ? `<span class="cc-pill online"><span class="status-dot online"></span>${L.dirsConnected(group.healthyCount)}</span>`
          : `<span class="cc-pill amber"><span class="status-dot connecting"></span>${L.hasIssue}</span>`;

    card.innerHTML = `
      <div class="cc-group-head">
        <div class="cc-group-title-row">
          <span class="cc-card-title" style="font-size:13.5px">${L.groupName(group.index + 1)}</span>
          ${pillHtml}
        </div>
        <button class="cc-btn sm danger" data-act="delete-group" type="button">${L.deleteGroup}</button>
      </div>
      <div class="cc-folder-list"></div>
      <div class="cc-group-footer"></div>
    `;

    card.querySelector('[data-act="delete-group"]').addEventListener('click', () => {
      state.draftPolicy.communicationGroups.splice(group.index, 1);
      syncDraftInspection();
    });

    const listEl = card.querySelector('.cc-folder-list');
    if (group.members.length === 0) {
      listEl.innerHTML = `<div class="cc-card-sub" style="padding:4px 0">点击下方按钮挑选要放进本组的文件夹。</div>`;
    } else {
      group.members.forEach((m, mIdx) => {
        const row = document.createElement('div');
        row.className = 'cc-folder-row';
        const dotClass =
          m.status === 'healthy' ? 'online' : m.status === 'drifted' || m.status === 'ungranted' ? 'connecting' : 'error';
        row.innerHTML = `
          <div class="cc-folder-left">
            <span class="cc-folder-badge" aria-hidden="true">
              <svg class="cc-icon-sm" viewBox="0 0 24 24" fill="none"><path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h4.2l2 2h6.8a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-9Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>
            </span>
            <div class="cc-card-meta">
              <div style="display:flex;align-items:center;gap:6px">
                <span class="status-dot ${dotClass}"></span>
                <span class="cc-card-title">${escapeHtml(m.displayName)}</span>
              </div>
              <div class="cc-folder-path mono" title="${escapeHtml(m.path)}">${escapeHtml(m.path)}</div>
              ${m.status === 'healthy' ? '' : `<div class="cc-folder-err">${escapeHtml(m.detail)}</div>`}
            </div>
          </div>
          <div style="display:flex;gap:5px;flex-shrink:0"></div>
        `;
        const acts = row.lastElementChild;
        if (m.status === 'drifted' || m.status === 'ungranted') {
          const btnFix = document.createElement('button');
          btnFix.className = 'cc-btn sm';
          btnFix.type = 'button';
          btnFix.textContent = L.fix;
          btnFix.addEventListener('click', () => fixMemberGrant(m.path));
          acts.appendChild(btnFix);
        }
        const btnOut = document.createElement('button');
        btnOut.className = 'cc-btn sm';
        btnOut.type = 'button';
        btnOut.textContent = L.remove;
        btnOut.addEventListener('click', () => {
          state.draftPolicy.communicationGroups[group.index].splice(mIdx, 1);
          syncDraftInspection();
        });
        acts.appendChild(btnOut);
        listEl.appendChild(row);
      });
    }

    const footer = card.querySelector('.cc-group-footer');
    const btnPick = document.createElement('button');
    btnPick.className = 'cc-btn sm primary';
    btnPick.type = 'button';
    btnPick.textContent = L.pickAddFolder;
    btnPick.addEventListener('click', () => pickFolderIntoGroup(group.index));
    footer.appendChild(btnPick);

    const choices = existingProjectGrants.filter((g) => !group.members.some((m) => samePath(m.path, g.path)));
    if (choices.length > 0) {
      const sel = document.createElement('select');
      sel.className = 'cc-input flex-1';
      sel.style.height = '26px';
      sel.innerHTML =
        `<option value="">${L.quickAddExisting}</option>` +
        choices.map((g) => `<option value="${escapeHtml(g.path)}">${escapeHtml(baseName(g.path))} — ${escapeHtml(g.path)}</option>`).join('');
      sel.addEventListener('change', () => {
        if (!sel.value) return;
        state.draftPolicy.communicationGroups[group.index].push(sel.value);
        syncDraftInspection();
      });
      footer.appendChild(sel);
    }

    container.appendChild(card);
  });
}

function renderMatrixView() {
  const matrix = state.inspected?.matrix;
  const listEl = $('connProjectList');
  const detailEl = $('connDetailPane');
  const selA = $('checkProjectA');
  const selB = $('checkProjectB');

  if (!matrix || matrix.nodes.length === 0) {
    selA.innerHTML = '<option value="">（暂无项目）</option>';
    selB.innerHTML = '<option value="">（暂无项目）</option>';
    $('checkPairBadge').textContent = '暂无项目';
    $('checkPairBadge').className = 'cc-pill';
    $('checkPairReason').textContent = '';
    listEl.innerHTML = '<div class="cc-card-sub" style="padding:12px">暂无项目节点。</div>';
    detailEl.innerHTML = '<div class="cc-card-sub">添加项目目录后，点击左侧任意项目即可查看它的连通关系。</div>';
    return;
  }

  // Populate quick pair checker dropdowns (disambiguating duplicate names with shortParentPath)
  const prevA = selA.value;
  const prevB = selB.value;
  const optHtml = matrix.nodes
    .map((n, idx) => `<option value="${idx}">${escapeHtml(shortParentPath(n.path))}${n.state !== 'healthy' ? ` [${n.state}]` : ''}</option>`)
    .join('');
  selA.innerHTML = optHtml;
  selB.innerHTML = optHtml;
  selA.value = prevA !== '' && Number(prevA) < matrix.nodes.length ? prevA : '0';
  selB.value = prevB !== '' && Number(prevB) < matrix.nodes.length ? prevB : String(Math.min(1, matrix.nodes.length - 1));
  updatePairChecker();

  // Filter left list O(N)
  const q = state.connQuery.trim().toLowerCase();
  const indexedNodes = matrix.nodes.map((node, idx) => {
    const peerCount = matrix.cells[idx].filter((c, j) => j !== idx && c.allowed).length;
    return { node, idx, peerCount };
  });
  const visible = indexedNodes.filter(
    ({ node }) => !q || node.displayName.toLowerCase().includes(q) || node.path.toLowerCase().includes(q),
  );

  if (!state.selectedConnKey || !matrix.nodes.some((n) => n.key === state.selectedConnKey)) {
    state.selectedConnKey = visible[0]?.node.key || matrix.nodes[0].key;
  }

  listEl.innerHTML = '';
  if (visible.length === 0) {
    listEl.innerHTML = '<div class="cc-card-sub" style="padding:12px">没有匹配的项目。</div>';
  } else {
    visible.forEach(({ node, peerCount }) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `cc-conn-item ${node.key === state.selectedConnKey ? 'active' : ''}`;
      const dotCls = node.state === 'healthy' ? 'online' : node.state === 'drifted' ? 'connecting' : 'error';
      const rightMeta =
        node.state !== 'healthy'
          ? `<span class="cc-pill ${node.state === 'drifted' ? 'amber' : 'danger'}">${node.state === 'missing' ? '缺失' : node.state === 'drifted' ? '漂移' : '异常'}</span>`
          : peerCount > 0
            ? `<span class="cc-pill online">${peerCount} 互通</span>`
            : `<span class="cc-cat-count">仅同项目</span>`;

      btn.innerHTML = `
        <div class="cc-card-meta">
          <div style="display:flex;align-items:center;gap:6px">
            <span class="status-dot ${dotCls}"></span>
            <span class="cc-card-title">${escapeHtml(node.displayName)}</span>
          </div>
          <div class="cc-folder-path mono" title="${escapeHtml(node.path)}">${escapeHtml(shortParentPath(node.path))}</div>
        </div>
        ${rightMeta}
      `;
      btn.addEventListener('click', () => {
        state.selectedConnKey = node.key;
        renderMatrixView();
      });
      listEl.appendChild(btn);
    });
  }

  // Render right detail pane for the selected project
  const selIdx = matrix.nodes.findIndex((n) => n.key === state.selectedConnKey);
  if (selIdx < 0) return;
  const selNode = matrix.nodes[selIdx];
  const peers = [];
  const sameRepoPeers = [];
  matrix.cells[selIdx].forEach((cell, j) => {
    if (j === selIdx) return;
    if (cell.level === 'same_repo') sameRepoPeers.push({ node: matrix.nodes[j], cell });
    else if (cell.allowed) peers.push({ node: matrix.nodes[j], cell });
  });

  const L = t();
  const isHealthy = selNode.state === 'healthy';
  const statusPill = isHealthy
    ? `<span class="cc-pill online"><span class="status-dot online"></span>${L.connHealthyPill}</span>`
    : `<span class="cc-pill ${selNode.state === 'drifted' ? 'amber' : 'danger'}">${escapeHtml(selNode.stateReason)}</span>`;

  const peersHtml =
    peers.length === 0
      ? `<div class="cc-card-sub">${L.connNoPeers}</div>`
      : `<div class="cc-stack">${peers
          .map(
            ({ node, cell }) => `
            <div class="cc-card online">
              <div class="cc-card-meta">
                <div style="display:flex;align-items:center;gap:6px">
                  <span class="status-dot online"></span>
                  <span class="cc-card-title">${escapeHtml(node.displayName)}</span>
                  <span class="cc-pill online">${escapeHtml(cell.label)}</span>
                </div>
                <div class="cc-card-sub mono" title="${escapeHtml(node.path)}">${escapeHtml(node.path)}</div>
              </div>
            </div>`,
          )
          .join('')}</div>`;

  const sameRepoHtml = sameRepoPeers.length
    ? `<div>
        <div class="cc-conn-section-title">${L.connSameRepoTitle}</div>
        <div class="cc-stack">${sameRepoPeers
          .map(
            ({ node }) => `
            <div class="cc-card">
              <div class="cc-card-meta">
                <div class="cc-card-title">${escapeHtml(node.displayName)}</div>
                <div class="cc-card-sub mono">${escapeHtml(node.path)}</div>
              </div>
              <span class="cc-pill">${L.connSameRepoBadge}</span>
            </div>`,
          )
          .join('')}</div>
      </div>`
    : '';

  detailEl.innerHTML = `
    <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-bottom:12px;border-bottom:1px solid var(--cc-border)">
      <div class="cc-card-meta">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span style="font-size:15px;font-weight:700;color:var(--cc-ink)">${escapeHtml(selNode.displayName)}</span>
          ${statusPill}
        </div>
        <div class="cc-card-sub mono" style="margin-top:4px;white-space:normal;word-break:break-all">${escapeHtml(selNode.path)}</div>
      </div>
      <div id="connDetailActions" style="display:flex;gap:6px;flex-shrink:0"></div>
    </div>
    <div>
      <div class="cc-conn-section-title">${L.connPeersTitle(peers.length)}</div>
      ${peersHtml}
    </div>
    ${sameRepoHtml}
  `;

  if (!isHealthy) {
    const acts = $('connDetailActions');
    if (selNode.state === 'drifted') {
      const btnRebind = document.createElement('button');
      btnRebind.className = 'cc-btn sm primary';
      btnRebind.type = 'button';
      btnRebind.textContent = L.rebindOneClick;
      btnRebind.addEventListener('click', () => fixMemberGrant(selNode.path, selNode.kind));
      acts.appendChild(btnRebind);
    }
    if (selNode.inGrants) {
      const btnRemove = document.createElement('button');
      btnRemove.className = 'cc-btn sm danger';
      btnRemove.type = 'button';
      btnRemove.textContent = L.removeOldEntry;
      btnRemove.addEventListener('click', () => {
        state.draftPolicy.grants = state.draftPolicy.grants.filter((g) => !samePath(g.path, selNode.path));
        if (state.draftPolicy.version === 2) {
          state.draftPolicy.communicationGroups = state.draftPolicy.communicationGroups
            .map((grp) => grp.filter((m) => !samePath(m, selNode.path)))
            .filter((grp) => grp.length > 0);
        }
        state.selectedConnKey = null;
        syncDraftInspection();
        toast(`已从草稿移除 ${selNode.displayName}，点击右上角「保存生效」写入`, 'ok');
      });
      acts.appendChild(btnRemove);
    }
  }
}

function updatePairChecker() {
  const matrix = state.inspected?.matrix;
  if (!matrix || matrix.nodes.length === 0) return;
  const i = Number($('checkProjectA').value);
  const j = Number($('checkProjectB').value);
  const cell = matrix.cells[i]?.[j];
  if (!cell) return;
  const L = t();
  const badge = $('checkPairBadge');
  badge.textContent = cell.allowed ? L.connAllow(cell.label) : L.connBlock(cell.label);
  badge.className = `cc-pill ${cell.allowed ? 'online' : cell.level === 'isolated' ? '' : 'danger'}`;
  $('checkPairReason').textContent = cell.reason;
}

function renderWorkspaceView() {
  const L = t();
  const grants = state.inspected?.grants || [];
  const grantsWrap = $('grantsList');
  if (grants.length === 0) {
    grantsWrap.innerHTML = `<div class="cc-empty"><h3>${L.grantsHeading}</h3><p>${L.wsBoxSub}</p></div>`;
  } else {
    grantsWrap.innerHTML = '';
    grants.forEach((g) => {
      const card = document.createElement('div');
      card.className = `cc-card ${g.status === 'healthy' ? 'online' : ''}`;
      const pill =
        g.status === 'healthy'
          ? `<span class="cc-pill online">${L.okTag}</span>`
          : g.status === 'drifted'
            ? `<span class="cc-pill amber">${L.driftedTag}</span>`
            : `<span class="cc-pill danger">${escapeHtml(g.status)}</span>`;

      card.innerHTML = `
        <div class="cc-card-meta">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <span class="cc-card-title">${escapeHtml(g.displayName)}</span>
            <span class="cc-pill">${g.entry.kind === 'parent' ? L.parentTag : L.projectTag}</span>
            ${pill}
          </div>
          <div class="cc-card-sub mono" title="${escapeHtml(g.entry.path)}">${escapeHtml(g.entry.path)}</div>
        </div>
        <div style="display:flex;gap:5px;flex-shrink:0"></div>
      `;
      const acts = card.lastElementChild;
      if (g.status === 'drifted') {
        const btnFix = document.createElement('button');
        btnFix.className = 'cc-btn sm';
        btnFix.type = 'button';
        btnFix.textContent = L.rebindBtn;
        btnFix.addEventListener('click', () => fixMemberGrant(g.entry.path, g.entry.kind));
        acts.appendChild(btnFix);
      }
      const btnDel = document.createElement('button');
      btnDel.className = 'cc-btn sm';
      btnDel.type = 'button';
      btnDel.textContent = L.delBtn;
      btnDel.addEventListener('click', () => {
        const removed = state.draftPolicy.grants.splice(g.index, 1)[0];
        if (removed && state.draftPolicy.version === 2) {
          state.draftPolicy.communicationGroups = state.draftPolicy.communicationGroups
            .map((grp) => grp.filter((m) => !samePath(m, removed.path)))
            .filter((grp) => grp.length > 0);
        }
        syncDraftInspection();
      });
      acts.appendChild(btnDel);
      grantsWrap.appendChild(card);
    });
  }

  const denies = state.inspected?.denies || [];
  const deniesWrap = $('deniesList');
  if (denies.length === 0) {
    deniesWrap.innerHTML = `<div class="cc-card-sub" style="padding:6px 2px">暂无禁止目录。</div>`;
  } else {
    deniesWrap.innerHTML = '';
    denies.forEach((d) => {
      const card = document.createElement('div');
      card.className = 'cc-card';
      card.innerHTML = `
        <div class="cc-card-meta">
          <div style="display:flex;align-items:center;gap:6px">
            <span class="cc-card-title">${escapeHtml(d.displayName)}</span>
            <span class="cc-pill danger">已禁止</span>
          </div>
          <div class="cc-card-sub mono" title="${escapeHtml(d.entry.path)}">${escapeHtml(d.entry.path)}</div>
        </div>
        <button class="cc-btn sm" type="button">解除</button>
      `;
      card.querySelector('button').addEventListener('click', () => {
        state.draftPolicy.denies.splice(d.index, 1);
        syncDraftInspection();
      });
      deniesWrap.appendChild(card);
    });
  }
}

function renderCliView() {
  const exe = state.session?.exePath || 'TriBridgePolicyManager.exe';
  const cli = state.session?.cliPath || 'bin\\cli.mjs';
  $('cliSnippetPre').textContent = [
    '# 1. 新建跨项目互通组（强制弹 Windows 居中确认窗，点「允许并生效」写入）',
    `"${exe}" group-add "E:\\项目A" "E:\\项目B" --from codex --reason "联调接口"`,
    '',
    '# 2. 将新文件夹加入已有互通组 #1（支持 antigravity / codex / grok / claude）',
    `"${exe}" group-add "E:\\项目C" --group 1 --from grok --reason "接入 Grok Build"`,
    '',
    '# 3. 从互通组 #1 移出文件夹 / 删除组',
    `"${exe}" group-remove "E:\\项目B" --group 1`,
    `"${exe}" group-delete --group 1`,
    '',
    '# 4. 只读查看当前所有互通组（不弹窗）',
    `node "${cli}" status`,
  ].join('\n');
  $('policyPathLine').textContent = state.session?.policyFile || '';
}

function renderBackupsView() {
  const wrap = $('backupsList');
  if (state.backups.length === 0) {
    wrap.innerHTML = `<div class="cc-empty"><h3>暂无历史备份</h3><p>每次保存更改或弹窗批准时，旧版 projects.json 都会自动存档在这里。</p></div>`;
    return;
  }
  wrap.innerHTML = '';
  state.backups.forEach((b) => {
    const card = document.createElement('div');
    card.className = 'cc-card';
    card.innerHTML = `
      <div class="cc-card-meta">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span class="cc-card-title mono" style="font-size:12px">${escapeHtml(b.id)}</span>
          <span class="cc-pill">${escapeHtml(b.reason)}</span>
        </div>
        <div class="cc-card-sub">${escapeHtml(new Date(b.mtime).toLocaleString())} · ${b.groupsCount} groups · ${b.grantsCount} grants · ${(b.bytes / 1024).toFixed(1)} KB</div>
      </div>
      <button class="cc-btn sm" type="button">${t().previewRollback}</button>
    `;
    card.querySelector('button').addEventListener('click', () => handlePreviewRollback(b.id));
    wrap.appendChild(card);
  });
}

function renderBridgeSettingsCard() {
  const L = t();
  const bs = state.bridgeSettings;
  const badge = $('bsStatusBadge');
  const btn = $('btnToggleAutoStartCards');
  const pathLine = $('bsPathLine');
  if (!bs || !badge || !btn || !pathLine) return;

  const isOn = bs.auto_start_cards === true;
  if (bs.source === 'bridge-settings') {
    badge.textContent = isOn ? L.bsOnOwned : L.bsOffOwned;
    badge.className = `cc-pill ${isOn ? 'online' : ''}`;
    btn.textContent = isOn ? L.bsBtnDisable : L.bsBtnEnable;
    btn.className = `cc-btn ${isOn ? '' : 'primary'}`;
    btn.dataset.nextValue = String(!isOn);
  } else if (bs.source === 'legacy-local-card-bridge') {
    badge.textContent = isOn ? L.bsOnLegacy : L.bsOffLegacy;
    badge.className = `cc-pill ${isOn ? 'amber' : ''}`;
    btn.textContent = isOn ? L.bsBtnTakeover : L.bsBtnEnable;
    btn.className = 'cc-btn primary';
    btn.dataset.nextValue = 'true';
  } else {
    badge.textContent = L.bsNone;
    badge.className = 'cc-pill';
    btn.textContent = L.bsBtnEnable;
    btn.className = 'cc-btn primary';
    btn.dataset.nextValue = 'true';
  }

  pathLine.textContent = `${bs.file}${bs.updated_at ? ` · ${new Date(bs.updated_at).toLocaleString()}` : ''}`;
}

function renderAll() {
  renderChrome();
  renderGroupsView();
  renderMatrixView();
  renderBridgeSettingsCard();
  renderWorkspaceView();
  renderCliView();
  renderBackupsView();
}

// === ACTIONS ===

function createNewGroup() {
  if (state.draftPolicy.version !== 2) {
    toast('请先升级为 v2 草稿', 'warn');
    return;
  }
  state.draftPolicy.communicationGroups.push([]);
  syncDraftInspection();
  toast('已新建空白互通组，请点击「+ 选择文件夹加入」', 'ok');
}

async function pickFolderIntoGroup(groupIndex) {
  try {
    const res = await api('/api/policy/pick-dir', {
      method: 'POST',
      body: { title: `选择要加入互通组 #${groupIndex + 1} 的文件夹`, kind: 'project' },
    });
    if (res.cancelled || !res.entry) return;
    const canonical = res.entry.path;
    const hasProjectGrant = state.draftPolicy.grants.some((g) => g.kind === 'project' && samePath(g.path, canonical));
    if (!hasProjectGrant) {
      state.draftPolicy.grants.push({ ...res.entry, standalone: false });
    }
    const grp = state.draftPolicy.communicationGroups[groupIndex];
    if (!grp.some((m) => samePath(m, canonical))) {
      grp.push(canonical);
      toast(`已将 ${baseName(canonical)} 加入互通组 #${groupIndex + 1}`, 'ok');
    } else {
      toast(`${baseName(canonical)} 已在该互通组中`, 'warn');
    }
    await syncDraftInspection();
  } catch (error) {
    toast(`选择目录失败：${error.message}`, 'err');
  }
}

async function fixMemberGrant(targetPath, kind = 'project') {
  try {
    const existingIdx = state.draftPolicy.grants.findIndex((g) => g.kind === kind && samePath(g.path, targetPath));
    const standalone = existingIdx >= 0 ? state.draftPolicy.grants[existingIdx].standalone : false;
    const res = await api('/api/policy/inspect-dir', {
      method: 'POST',
      body: { path: targetPath, kind, standalone },
    });
    if (!res.entry) {
      toast(res.inspected?.error || '目录不存在，无法修复', 'err');
      return;
    }
    if (existingIdx >= 0) state.draftPolicy.grants[existingIdx] = res.entry;
    else state.draftPolicy.grants.push(res.entry);
    toast(`已修复 ${baseName(targetPath)} 的目录绑定`, 'ok');
    await syncDraftInspection();
  } catch (error) {
    toast(`修复失败：${error.message}`, 'err');
  }
}

async function addWorkspaceOrDeny(mode, explicitPath = null) {
  try {
    const isDeny = mode === 'deny';
    const kind = mode === 'parent' ? 'parent' : 'project';
    let entry = null;

    if (explicitPath) {
      const res = await api('/api/policy/inspect-dir', {
        method: 'POST',
        body: { path: explicitPath, kind },
      });
      entry = res.entry;
      if (!entry) {
        toast(res.inspected?.error || '无效目录路径', 'err');
        return;
      }
    } else {
      const title =
        mode === 'parent'
          ? '选择代码总工作区目录（其下所有子项目默认同项目互通）'
          : isDeny
            ? '选择要加入禁止黑名单的目录'
            : '选择要放行的单个项目目录';
      const res = await api('/api/policy/pick-dir', { method: 'POST', body: { title, kind } });
      if (res.cancelled || !res.entry) return;
      entry = res.entry;
    }

    const list = isDeny ? state.draftPolicy.denies : state.draftPolicy.grants;
    const idx = list.findIndex((e) => e.kind === entry.kind && samePath(e.path, entry.path));
    if (idx >= 0) list[idx] = entry;
    else list.push(entry);
    toast('已加入草稿，点击右上角「保存生效」写入', 'ok');
    await syncDraftInspection();
  } catch (error) {
    toast(`操作失败：${error.message}`, 'err');
  }
}

function openPlainConfirmModal({ title, diff, confirmLabel, onConfirm }) {
  $('modalTitle').textContent = title;
  const lines = [];
  for (const c of diff.connectivityDelta?.newlyConnected || []) {
    lines.push(`<div class="delta-plus">+ 新增跨项目互通：<strong>${escapeHtml(baseName(c.a))}</strong> ↔ <strong>${escapeHtml(baseName(c.b))}</strong></div>`);
  }
  for (const d of diff.connectivityDelta?.newlyDisconnected || []) {
    lines.push(`<div class="delta-minus">- 断开跨项目互通：<strong>${escapeHtml(baseName(d.a))}</strong> ↔ <strong>${escapeHtml(baseName(d.b))}</strong></div>`);
  }
  if (diff.grants.added.length) lines.push(`<div>• 新增放行目录 ${diff.grants.added.length} 项</div>`);
  if (diff.grants.removed.length) lines.push(`<div>• 移除放行目录 ${diff.grants.removed.length} 项</div>`);
  if (diff.grants.changed.length) lines.push(`<div>• 更新目录绑定 ${diff.grants.changed.length} 项</div>`);
  if (diff.denies.added.length) lines.push(`<div>• 新增禁止目录 ${diff.denies.added.length} 项</div>`);
  if (diff.denies.removed.length) lines.push(`<div>• 解除禁止目录 ${diff.denies.removed.length} 项</div>`);
  if (diff.versionChanged) lines.push(`<div>• 策略格式升级：v${diff.beforeVersion} → v${diff.afterVersion}</div>`);
  if (lines.length === 0) lines.push(`<div class="cc-card-sub">分组列表结构已更新</div>`);

  const L = t();
  $('modalBody').innerHTML = `
    <div class="cc-summary-box">${lines.join('')}</div>
    <div class="cc-card-sub">${L.backupNotice}</div>
    <details class="cc-details">
      <summary>${L.jsonDiffSummary}</summary>
      <div class="cc-diff-grid">
        <pre class="cc-diff-pre mono">${escapeHtml(diff.beforeJson)}</pre>
        <pre class="cc-diff-pre mono">${escapeHtml(diff.afterJson)}</pre>
      </div>
    </details>
  `;

  const footer = $('modalFooter');
  footer.innerHTML = '';
  const btnCancel = document.createElement('button');
  btnCancel.className = 'cc-btn';
  btnCancel.type = 'button';
  btnCancel.textContent = L.cancel;
  btnCancel.addEventListener('click', closeModal);

  const btnOk = document.createElement('button');
  btnOk.className = 'cc-btn primary';
  btnOk.type = 'button';
  btnOk.textContent = confirmLabel;
  btnOk.addEventListener('click', async () => {
    btnOk.disabled = true;
    try {
      await onConfirm();
      closeModal();
    } finally {
      btnOk.disabled = false;
    }
  });

  footer.appendChild(btnCancel);
  footer.appendChild(btnOk);
  $('modalBackdrop').classList.remove('hidden');
}

function closeModal() {
  $('modalBackdrop').classList.add('hidden');
}

async function handleSaveClick() {
  try {
    const res = await api('/api/policy/preview-diff', { method: 'POST', body: { policy: state.draftPolicy } });
    openPlainConfirmModal({
      title: t().saveModalTitle,
      diff: res.diff,
      confirmLabel: t().saveConfirm,
      onConfirm: async () => {
        const saved = await api('/api/policy/save', {
          method: 'POST',
          body: { policy: state.draftPolicy, expectedRevision: state.savedRevision, reason: 'manual-save' },
        });
        toast(saved.backup ? '已保存生效（旧配置已自动备份）' : '已创建并保存 projects.json', 'ok');
        await loadAll();
      },
    });
  } catch (error) {
    toast(`保存前校验失败：${error.message}`, 'err');
  }
}

async function handlePreviewRollback(backupId) {
  try {
    const res = await api(`/api/backups/${encodeURIComponent(backupId)}`);
    openPlainConfirmModal({
      title: t().rollbackModalTitle,
      diff: res.diff,
      confirmLabel: t().rollbackConfirm,
      onConfirm: async () => {
        await api(`/api/backups/${encodeURIComponent(backupId)}/rollback`, {
          method: 'POST',
          body: { expectedRevision: state.savedRevision },
        });
        toast('已回滚到所选历史快照', 'ok');
        await loadAll();
      },
    });
  } catch (error) {
    toast(`读取备份失败：${error.message}`, 'err');
  }
}

function bindEvents() {
  document.querySelectorAll('.cc-nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  $('btnToggleTheme').addEventListener('click', () => applyTheme(!state.dark));
  $('btnToggleLang').addEventListener('click', () => applyLanguage(state.lang === 'zh' ? 'en' : 'zh'));
  $('btnRefresh').addEventListener('click', () => loadAll({ preserveDraft: true }).then(() => toast(state.lang === 'en' ? 'Refreshed from disk' : '已刷新最新配置', 'ok')));
  $('btnRefreshBackups').addEventListener('click', () => loadAll({ preserveDraft: true }).then(() => toast('已刷新备份列表', 'ok')));
  $('btnHeaderNewGroup').addEventListener('click', createNewGroup);
  $('btnSave').addEventListener('click', handleSaveClick);
  $('btnDiscard').addEventListener('click', () => {
    state.draftPolicy = structuredClone(state.savedPolicy);
    syncDraftInspection();
    toast('已撤销未保存改动', 'warn');
  });

  $('groupSearchInput').addEventListener('input', (e) => {
    state.query = e.target.value;
    renderGroupsView();
  });

  $('connSearchInput').addEventListener('input', (e) => {
    state.connQuery = e.target.value;
    renderMatrixView();
  });
  $('checkProjectA').addEventListener('change', updatePairChecker);
  $('checkProjectB').addEventListener('change', updatePairChecker);

  $('btnUpgradeV2').addEventListener('click', async () => {
    try {
      const res = await api('/api/policy/upgrade-v2', { method: 'POST', body: { policy: state.draftPolicy } });
      state.draftPolicy = res.policy;
      state.inspected = res.inspected;
      setDirty(true);
      renderAll();
      toast('已转为 v2 草稿，点击右上角「保存生效」写入', 'ok');
    } catch (error) {
      toast(`升级失败：${error.message}`, 'err');
    }
  });

  $('btnAddParentWorkspace').addEventListener('click', () => addWorkspaceOrDeny('parent'));
  $('btnToggleAutoStartCards').addEventListener('click', async () => {
    const btn = $('btnToggleAutoStartCards');
    const nextVal = btn.dataset.nextValue === 'true';
    btn.disabled = true;
    try {
      const saved = await api('/api/bridge-settings', {
        method: 'POST',
        body: { auto_start_cards: nextVal },
      });
      state.bridgeSettings = saved;
      renderBridgeSettingsCard();
      toast(nextVal ? t().bsSavedOn : t().bsSavedOff, 'ok');
    } catch (error) {
      toast(`${error.message}`, 'err');
    } finally {
      btn.disabled = false;
    }
  });
  $('btnAddSingleProject').addEventListener('click', () => addWorkspaceOrDeny('project'));
  $('btnAddDenyDir').addEventListener('click', () => addWorkspaceOrDeny('deny'));
  $('btnAddManualPath').addEventListener('click', () => {
    const p = $('manualPathInput').value.trim();
    if (!p) return;
    const mode = $('manualTarget').value;
    $('manualPathInput').value = '';
    addWorkspaceOrDeny(mode, p);
  });

  $('btnCopyCliCmd').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('cliSnippetPre').textContent);
      toast('已复制调用命令', 'ok');
    } catch {
      toast('复制失败，请手动选中复制', 'warn');
    }
  });

  let lastUpdateCheck = null;
  if ($('btnCheckUpdate')) {
    $('btnCheckUpdate').addEventListener('click', async () => {
      const L = t();
      const btn = $('btnCheckUpdate');
      const applyBtn = $('btnApplyGitUpdate');
      const dlBtn = $('btnOpenRelease');
      const statusLine = $('updateStatusLine');
      const commitBadge = $('gitCommitBadge');
      const commitsBox = $('updateCommitsBox');
      btn.disabled = true;
      if (applyBtn) applyBtn.classList.add('hidden');
      if (commitsBox) commitsBox.classList.add('hidden');
      if (statusLine) statusLine.textContent = L.updateChecking;
      try {
        const res = await api('/api/update-check');
        lastUpdateCheck = res;
        if (statusLine) statusLine.dataset.checked = '1';
        if (!res.ok) {
          if (statusLine) statusLine.textContent = L.updateFailed(res.error || 'network error');
          toast(L.updateFailed(res.error || 'network error'), 'warn');
          return;
        }
        if ($('appVersionBadge')) $('appVersionBadge').textContent = `v${res.current_version}`;
        if (commitBadge && res.git_available && res.local_commit) {
          commitBadge.textContent = `${res.branch || 'main'}@${res.local_commit}`;
          commitBadge.classList.remove('hidden');
        }
        if (res.mode === 'git' && res.commits_behind > 0) {
          if (commitsBox && Array.isArray(res.incoming_commits) && res.incoming_commits.length > 0) {
            commitsBox.textContent = res.incoming_commits.join('\n');
            commitsBox.classList.remove('hidden');
          }
          if (res.can_apply_git) {
            if (statusLine) statusLine.textContent = L.updateGitAvailable(res.commits_behind, res.local_commit, res.remote_commit);
            if (applyBtn) {
              applyBtn.textContent = L.updateBtnApply;
              applyBtn.classList.remove('hidden');
            }
            if (dlBtn) dlBtn.classList.add('hidden');
            toast(L.updateGitAvailable(res.commits_behind, res.local_commit, res.remote_commit), 'ok');
          } else {
            if (statusLine) statusLine.textContent = L.updateGitBlocked(res.commits_behind, res.block_reason || 'blocked');
            if (dlBtn) {
              dlBtn.href = res.release_url;
              dlBtn.textContent = L.updateBtnDownload;
              dlBtn.classList.remove('hidden');
            }
            toast(L.updateGitBlocked(res.commits_behind, res.block_reason || 'blocked'), 'warn');
          }
        } else if (res.has_update) {
          if (statusLine) statusLine.textContent = L.updateAvailable(res.current_version, res.latest_version);
          if (applyBtn && res.can_apply_release) {
            applyBtn.textContent = L.updateBtnApply;
            applyBtn.classList.remove('hidden');
          }
          if (dlBtn) {
            dlBtn.href = res.release_url;
            dlBtn.textContent = L.updateBtnDownload;
            dlBtn.classList.remove('hidden');
          }
          toast(L.updateAvailable(res.current_version, res.latest_version), 'ok');
        } else {
          if (statusLine) statusLine.textContent = L.updateUpToDate(res.current_version, res.local_commit);
          if (dlBtn) dlBtn.classList.add('hidden');
          toast(L.updateUpToDate(res.current_version, res.local_commit), 'ok');
        }
      } catch (error) {
        if (statusLine) statusLine.textContent = L.updateFailed(error.message);
        toast(L.updateFailed(error.message), 'err');
      } finally {
        btn.disabled = false;
      }
    });
  }

  if ($('btnApplyGitUpdate')) {
    $('btnApplyGitUpdate').addEventListener('click', () => {
      const L = t();
      const isGit = lastUpdateCheck?.mode === 'git';
      const lines = (lastUpdateCheck?.incoming_commits || []).map((c) => `<li><code>${escapeHtml(c)}</code></li>`).join('');
      const desc = isGit
        ? '将执行 <code>git pull --ff-only origin main</code>（严格快进，不覆盖未提交修改），并自动同步本机已安装的桌面插件（不触碰 <code>projects.json</code>）。'
        : `将从 GitHub Releases 下载官方 <code>${escapeHtml(lastUpdateCheck?.tag_name || 'latest')}</code> 绿色包并就地覆盖更新本目录（绝不触碰 <code>projects.json</code>）。`;
      openModal({
        title: L.updateModalTitle,
        bodyHtml: `
          <div class="cc-banner neutral" style="margin-bottom:10px">
            <div>${desc}</div>
          </div>
          ${lines ? `<ul class="cc-summary-list">${lines}</ul>` : ''}
        `,
        confirmLabel: L.updateModalConfirm,
        onConfirm: async () => {
          const statusLine = $('updateStatusLine');
          const applyBtn = $('btnApplyGitUpdate');
          if (statusLine) statusLine.textContent = L.updateApplying;
          if (applyBtn) applyBtn.disabled = true;
          try {
            const res = await api('/api/update-apply', { method: 'POST', body: { syncBridge: true } });
            const fromLabel = res.before_commit || `v${res.before_version || ''}`;
            const toLabel = res.after_commit || `v${res.after_version || ''}`;
            const msg = L.updateApplied(fromLabel, toLabel, res.synced_targets || []);
            if (statusLine) statusLine.textContent = msg;
            if (applyBtn) applyBtn.classList.add('hidden');
            if ($('gitCommitBadge') && res.after_commit) $('gitCommitBadge').textContent = `main@${res.after_commit}`;
            if ($('appVersionBadge') && (res.new_version || res.after_version)) {
              $('appVersionBadge').textContent = `v${res.new_version || res.after_version}`;
            }
            if ($('updateCommitsBox')) $('updateCommitsBox').classList.add('hidden');
            toast(msg, 'ok');
          } catch (error) {
            if (statusLine) statusLine.textContent = L.updateFailed(error.message);
            toast(L.updateFailed(error.message), 'err');
          } finally {
            if (applyBtn) applyBtn.disabled = false;
          }
        },
      });
    });
  }

  $('btnCloseModal').addEventListener('click', closeModal);
  $('modalBackdrop').addEventListener('click', (e) => {
    if (e.target === $('modalBackdrop')) closeModal();
  });

  window.addEventListener('focus', () => {
    loadAll({ preserveDraft: true }).catch(() => {});
  });
}

function connectLiveLifecycle() {
  if (typeof EventSource === 'undefined') return;
  try {
    const stream = new EventSource('/api/live');
    window.addEventListener('pagehide', () => {
      try {
        stream.close();
      } catch {
        // ignore
      }
    });
  } catch {
    // ignore
  }
}

applyTheme(state.dark);
applyLanguage(state.lang);
bindEvents();
switchView('groups');
connectLiveLifecycle();
loadAll().catch((error) => toast(`Load failed: ${error.message}`, 'err'));
