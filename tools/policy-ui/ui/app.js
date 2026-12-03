// Tri-Bridge Policy Manager — CC Switch Minimalist Neutral UI Controller.
// Zero external dependencies, strict CSP compliant (no inline event handlers).

const VIEW_META = {
  groups: { title: '跨项目互通组', sub: '同项目默认互通 · 跨项目按组放行' },
  matrix: { title: '连通总览', sub: '实时推演任意两个目录的通信权限' },
  workspace: { title: '工作区与黑名单', sub: '放行总工作区目录或管理最高优先级禁止列表' },
  cli: { title: 'AI 弹窗命令', sub: '三端 AI 无需额外 MCP，一行命令触发原生确认弹窗' },
  backups: { title: '备份与回滚', sub: '每次写入自动存档，随时预览差异并一键回滚' },
};

const state = {
  session: null,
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
};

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
  $('themeLabel').textContent = state.dark ? '浅色' : '深色';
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
  const [policyData, backupsData] = await Promise.all([api('/api/policy'), api('/api/backups')]);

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
  const meta = VIEW_META[view] || VIEW_META.groups;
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

  $('summaryStrip').innerHTML = `
    <div class="cc-card ${summary.groupCount > 0 ? 'online' : ''}">
      <div class="cc-card-meta">
        <div class="cc-card-title">跨项目互通组</div>
        <div class="cc-card-sub">组内不同目录可三端互发</div>
      </div>
      <div class="cc-kpi-num">${summary.groupCount}</div>
    </div>
    <div class="cc-card">
      <div class="cc-card-meta">
        <div class="cc-card-title">生效互通对</div>
        <div class="cc-card-sub">当前可跨项目通信的项目对</div>
      </div>
      <div class="cc-kpi-num">${summary.activeCrossProjectPairs}</div>
    </div>
    <div id="kpiHealthCard" class="cc-card cc-card-clickable" title="点击前往「工作区与黑名单」查看或修复">
      <div class="cc-card-meta">
        <div class="cc-card-title">目录绑定状态</div>
        <div class="cc-card-sub">${issues === 0 ? `全部 ${summary.healthyGrants} 项正常` : `${issues} 项漂移/缺失（点此查看处理）`}</div>
      </div>
      <span class="cc-pill ${issues === 0 ? 'online' : 'amber'}">
        <span class="status-dot ${issues === 0 ? 'online' : 'connecting'}"></span>
        ${issues === 0 ? '健康' : '去处理'}
      </span>
    </div>
  `;
  $('kpiHealthCard')?.addEventListener('click', () => switchView('workspace'));

  const container = $('groupsContainer');
  if (state.draftPolicy?.version !== 2) {
    container.innerHTML = `<div class="cc-empty"><h3>当前为旧版 v1 策略</h3><p>点击上方「升级为 v2 草稿」即可按组管理跨项目互联。</p></div>`;
    return;
  }

  const allGroups = state.inspected?.groups || [];
  const q = state.query.trim().toLowerCase();
  const filtered = allGroups.filter((g) => {
    if (!q) return true;
    return (
      `互通组 #${g.index + 1}`.toLowerCase().includes(q) ||
      g.members.some((m) => m.displayName.toLowerCase().includes(q) || m.path.toLowerCase().includes(q))
    );
  });

  if (allGroups.length === 0) {
    container.innerHTML = `
      <div class="cc-empty">
        <h3>尚未建立跨项目互通组</h3>
        <p>同一个项目目录内默认自动互通；当需要让 2 个或多个不同文件夹的项目互相发消息时，新建一个组把它们放进去即可。</p>
        <button id="btnEmptyCreate" class="cc-btn primary" type="button">+ 新建第一个互通组</button>
      </div>
    `;
    $('btnEmptyCreate').addEventListener('click', createNewGroup);
    return;
  }

  if (filtered.length === 0) {
    container.innerHTML = `<div class="cc-empty"><h3>没有匹配的互通组或目录</h3><p>换一个关键词试试，或清空搜索框查看全部 ${allGroups.length} 个互通组。</p></div>`;
    return;
  }

  const existingProjectGrants = (state.draftPolicy.grants || []).filter((g) => g.kind === 'project');
  container.innerHTML = '';

  filtered.forEach((group) => {
    const card = document.createElement('div');
    card.className = 'cc-group-card';

    const pillHtml =
      group.members.length < 2
        ? `<span class="cc-pill">再加 ${2 - group.members.length} 个目录</span>`
        : group.warnings.length === 0
          ? `<span class="cc-pill online"><span class="status-dot online"></span>${group.healthyCount} 目录互通</span>`
          : `<span class="cc-pill amber"><span class="status-dot connecting"></span>有异常目录</span>`;

    card.innerHTML = `
      <div class="cc-group-head">
        <div class="cc-group-title-row">
          <span class="cc-card-title" style="font-size:13.5px">互通组 #${group.index + 1}</span>
          ${pillHtml}
        </div>
        <button class="cc-btn sm danger" data-act="delete-group" type="button">删除组</button>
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
          btnFix.textContent = '修复';
          btnFix.addEventListener('click', () => fixMemberGrant(m.path));
          acts.appendChild(btnFix);
        }
        const btnOut = document.createElement('button');
        btnOut.className = 'cc-btn sm';
        btnOut.type = 'button';
        btnOut.textContent = '移出';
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
    btnPick.textContent = '+ 选择文件夹加入';
    btnPick.addEventListener('click', () => pickFolderIntoGroup(group.index));
    footer.appendChild(btnPick);

    const choices = existingProjectGrants.filter((g) => !group.members.some((m) => samePath(m.path, g.path)));
    if (choices.length > 0) {
      const sel = document.createElement('select');
      sel.className = 'cc-input flex-1';
      sel.style.height = '26px';
      sel.innerHTML =
        `<option value="">或从已有目录快速加入...</option>` +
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

  const isHealthy = selNode.state === 'healthy';
  const statusPill = isHealthy
    ? '<span class="cc-pill online"><span class="status-dot online"></span>目录正常 · 同项目默认互通</span>'
    : `<span class="cc-pill ${selNode.state === 'drifted' ? 'amber' : 'danger'}">${escapeHtml(selNode.stateReason)}</span>`;

  const peersHtml =
    peers.length === 0
      ? '<div class="cc-card-sub">当前未与任何其他目录跨项目互通（完全隔离，仅限同项目内三端协作）。</div>'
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
        <div class="cc-conn-section-title">同 Git 仓库（Worktree 自动同项目互通）</div>
        <div class="cc-stack">${sameRepoPeers
          .map(
            ({ node }) => `
            <div class="cc-card">
              <div class="cc-card-meta">
                <div class="cc-card-title">${escapeHtml(node.displayName)}</div>
                <div class="cc-card-sub mono">${escapeHtml(node.path)}</div>
              </div>
              <span class="cc-pill">同仓库</span>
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
      <div class="cc-conn-section-title">可跨项目互通的目录 (${peers.length})</div>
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
      btnRebind.textContent = '一键重绑';
      btnRebind.addEventListener('click', () => fixMemberGrant(selNode.path, selNode.kind));
      acts.appendChild(btnRebind);
    }
    if (selNode.inGrants) {
      const btnRemove = document.createElement('button');
      btnRemove.className = 'cc-btn sm danger';
      btnRemove.type = 'button';
      btnRemove.textContent = '移除旧条目';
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
  const badge = $('checkPairBadge');
  badge.textContent = cell.allowed ? `可互通 · ${cell.label}` : `不可互通 · ${cell.label}`;
  badge.className = `cc-pill ${cell.allowed ? 'online' : cell.level === 'isolated' ? '' : 'danger'}`;
  $('checkPairReason').textContent = cell.reason;
}

function renderWorkspaceView() {
  const grants = state.inspected?.grants || [];
  const grantsWrap = $('grantsList');
  if (grants.length === 0) {
    grantsWrap.innerHTML = `<div class="cc-empty"><h3>暂无已放行目录</h3><p>点击上方「+ 选择总工作区」添加代码根目录，其下项目即可自动同项目互通。</p></div>`;
  } else {
    grantsWrap.innerHTML = '';
    grants.forEach((g) => {
      const card = document.createElement('div');
      card.className = `cc-card ${g.status === 'healthy' ? 'online' : ''}`;
      const pill =
        g.status === 'healthy'
          ? '<span class="cc-pill online">正常</span>'
          : g.status === 'drifted'
            ? '<span class="cc-pill amber">身份漂移</span>'
            : `<span class="cc-pill danger">${escapeHtml(g.status)}</span>`;

      card.innerHTML = `
        <div class="cc-card-meta">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <span class="cc-card-title">${escapeHtml(g.displayName)}</span>
            <span class="cc-pill">${g.entry.kind === 'parent' ? '总工作区' : '单项目'}</span>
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
        btnFix.textContent = '重绑';
        btnFix.addEventListener('click', () => fixMemberGrant(g.entry.path, g.entry.kind));
        acts.appendChild(btnFix);
      }
      const btnDel = document.createElement('button');
      btnDel.className = 'cc-btn sm';
      btnDel.type = 'button';
      btnDel.textContent = '移除';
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
    '# 2. 将新文件夹加入已有互通组 #1',
    `"${exe}" group-add "E:\\项目C" --group 1 --from claude`,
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
        <div class="cc-card-sub">${escapeHtml(new Date(b.mtime).toLocaleString())} · ${b.groupsCount} 个互通组 · ${b.grantsCount} 个授权 · ${(b.bytes / 1024).toFixed(1)} KB</div>
      </div>
      <button class="cc-btn sm" type="button">预览并回滚</button>
    `;
    card.querySelector('button').addEventListener('click', () => handlePreviewRollback(b.id));
    wrap.appendChild(card);
  });
}

function renderAll() {
  renderChrome();
  renderGroupsView();
  renderMatrixView();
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

  $('modalBody').innerHTML = `
    <div class="cc-summary-box">${lines.join('')}</div>
    <div class="cc-card-sub">保存前将自动备份旧版 <code>projects.json</code> 到 <code>backups/</code>，再执行原子写入。</div>
    <details class="cc-details">
      <summary>展开查看底层 JSON 差异（可选）</summary>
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
  btnCancel.textContent = '取消';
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
      title: '确认保存跨项目互联配置',
      diff: res.diff,
      confirmLabel: '确认保存并生效',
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
      title: '确认回滚到历史备份',
      diff: res.diff,
      confirmLabel: '确认回滚',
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
  $('btnRefresh').addEventListener('click', () => loadAll({ preserveDraft: true }).then(() => toast('已刷新最新配置', 'ok')));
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

  $('btnCloseModal').addEventListener('click', closeModal);
  $('modalBackdrop').addEventListener('click', (e) => {
    if (e.target === $('modalBackdrop')) closeModal();
  });

  window.addEventListener('focus', () => {
    loadAll({ preserveDraft: true }).catch(() => {});
  });
}

applyTheme(state.dark);
bindEvents();
switchView('groups');
loadAll().catch((error) => toast(`加载失败：${error.message}`, 'err'));
