// Focused Cross-Project Group Manager UI for Tri-Bridge Policy Manager.
// Zero external dependencies, strict CSP compliant (no inline event handlers).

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
  drawerOpen: false,
  activeDrawerTab: 'workspace',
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

function toast(message, kind = 'ok') {
  const stack = $('toastStack');
  const el = document.createElement('div');
  el.className = `toast toast-${kind}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

async function api(url, { method = 'GET', body = null } = {}) {
  const headers = {};
  if (method !== 'GET') {
    headers['Content-Type'] = 'application/json';
    if (state.session?.csrfToken) {
      headers['X-CSRF-Token'] = state.session.csrfToken;
    }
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
    err.code = data.code;
    throw err;
  }
  return data;
}

function setDirty(flag) {
  state.dirty = Boolean(flag);
  $('btnSave').classList.toggle('hidden', !state.dirty);
  $('btnDiscard').classList.toggle('hidden', !state.dirty);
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

  const [policyData, backupsData] = await Promise.all([
    api('/api/policy'),
    api('/api/backups'),
  ]);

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

function renderHeaderAndBanners() {
  const ver = state.draftPolicy?.version ?? 2;
  const groupsCount = ver === 2 ? (state.draftPolicy?.communicationGroups?.length || 0) : 0;
  const crossPairs = state.inspected?.summary?.activeCrossProjectPairs || 0;
  const drifted = state.inspected?.summary?.driftedGrants || 0;

  $('statusSummaryText').textContent = `${groupsCount} 个互通组 · ${crossPairs} 对跨项目互通`;
  $('v1Banner').classList.toggle('hidden', ver !== 1);
  $('missingFileBanner').classList.toggle('hidden', state.exists);
  $('settingsBadge').classList.toggle('hidden', drifted === 0);
  $('drawerPolicyPath').textContent = state.session?.policyFile || '';
}

function renderGroups() {
  const container = $('groupsContainer');
  if (state.draftPolicy?.version !== 2) {
    container.innerHTML = `
      <div class="empty-groups">
        <h3>当前策略为旧版 v1</h3>
        <p>请点击上方“升级为 v2 草稿”，即可用直观的互通组卡片管理跨项目互联。</p>
      </div>
    `;
    return;
  }

  const groups = state.inspected?.groups || [];
  if (groups.length === 0) {
    container.innerHTML = `
      <div class="empty-groups">
        <h3>还没有建立跨项目互通组</h3>
        <p>同一个项目目录内默认自动互联；当需要让 2 个或多个不同文件夹的项目互相发消息时，建一个组把它们放进去即可。</p>
        <button id="btnEmptyCreateGroup" class="btn btn-primary" type="button">+ 新建第一个互通组</button>
      </div>
    `;
    $('btnEmptyCreateGroup').addEventListener('click', createNewGroup);
    return;
  }

  const existingProjectGrants = (state.draftPolicy.grants || []).filter((g) => g.kind === 'project');
  container.innerHTML = '';

  groups.forEach((group) => {
    const card = document.createElement('div');
    card.className = 'group-card';

    const statusPill =
      group.members.length < 2
        ? `<span class="pill-badge pill-neutral">再加 ${2 - group.members.length} 个文件夹即可互通</span>`
        : group.warnings.length === 0
          ? `<span class="pill-badge pill-ok">${group.healthyCount} 个文件夹互通中</span>`
          : `<span class="pill-badge pill-warn">有异常目录待处理</span>`;

    card.innerHTML = `
      <div class="group-card-head">
        <div class="group-title-wrap">
          <span class="group-name">互通组 #${group.index + 1}</span>
          ${statusPill}
        </div>
        <button class="btn btn-ghost-danger btn-xs" data-act="delete-group" type="button">删除组</button>
      </div>
      <div class="folder-list"></div>
      <div class="group-footer"></div>
    `;

    card.querySelector('[data-act="delete-group"]').addEventListener('click', () => {
      state.draftPolicy.communicationGroups.splice(group.index, 1);
      syncDraftInspection();
    });

    const folderList = card.querySelector('.folder-list');
    if (group.members.length === 0) {
      folderList.innerHTML = `<div class="muted-sm" style="margin:2px 0">点击下方按钮挑选要放进本组的文件夹。</div>`;
    } else {
      group.members.forEach((m, mIdx) => {
        const row = document.createElement('div');
        row.className = 'folder-row';
        const dotClass =
          m.status === 'healthy' ? 'status-dot-ok' : m.status === 'drifted' || m.status === 'ungranted' ? 'status-dot-warn' : 'status-dot-err';
        const errLine = m.status === 'healthy' ? '' : `<div class="folder-err">${escapeHtml(m.detail)}</div>`;

        row.innerHTML = `
          <div class="folder-info">
            <span class="status-dot ${dotClass}" aria-hidden="true"></span>
            <div style="min-width:0;flex:1">
              <div class="folder-name">${escapeHtml(m.displayName)}</div>
              <div class="folder-path mono">${escapeHtml(m.path)}</div>
              ${errLine}
            </div>
          </div>
          <div class="folder-row-actions"></div>
        `;

        const actWrap = row.querySelector('.folder-row-actions');
        if (m.status === 'drifted' || m.status === 'ungranted') {
          const btnFix = document.createElement('button');
          btnFix.className = 'btn btn-secondary btn-xs';
          btnFix.type = 'button';
          btnFix.textContent = '一键修复';
          btnFix.addEventListener('click', () => fixMemberGrant(m.path));
          actWrap.appendChild(btnFix);
        }

        const btnRemove = document.createElement('button');
        btnRemove.className = 'btn btn-ghost btn-xs';
        btnRemove.type = 'button';
        btnRemove.textContent = '移出';
        btnRemove.addEventListener('click', () => {
          state.draftPolicy.communicationGroups[group.index].splice(mIdx, 1);
          syncDraftInspection();
        });
        actWrap.appendChild(btnRemove);

        folderList.appendChild(row);
      });
    }

    const footer = card.querySelector('.group-footer');
    const btnPick = document.createElement('button');
    btnPick.className = 'btn btn-primary btn-sm';
    btnPick.type = 'button';
    btnPick.textContent = '+ 选择文件夹加入';
    btnPick.addEventListener('click', () => pickFolderIntoGroup(group.index));
    footer.appendChild(btnPick);

    const quickChoices = existingProjectGrants.filter((g) => !group.members.some((m) => samePath(m.path, g.path)));
    if (quickChoices.length > 0) {
      const sel = document.createElement('select');
      sel.className = 'input input-sm flex-1';
      sel.innerHTML =
        `<option value="">或从已有项目快速加入...</option>` +
        quickChoices.map((g) => `<option value="${escapeHtml(g.path)}">${escapeHtml(baseName(g.path))} (${escapeHtml(g.path)})</option>`).join('');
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

function renderDrawerContent() {
  if (!state.drawerOpen) return;

  const grants = state.inspected?.grants || [];
  const grantsWrap = $('grantsList');
  if (grants.length === 0) {
    grantsWrap.innerHTML = `<div class="muted-sm">尚未放行任何目录。</div>`;
  } else {
    grantsWrap.innerHTML = '';
    grants.forEach((g) => {
      const row = document.createElement('div');
      row.className = 'compact-row';
      const roleLabel =
        g.entry.kind === 'parent'
          ? '<span class="pill-badge pill-info">总工作区</span>'
          : '<span class="pill-badge pill-neutral">单项目</span>';
      const statePill =
        g.status === 'healthy'
          ? '<span class="pill-badge pill-ok">正常</span>'
          : g.status === 'drifted'
            ? '<span class="pill-badge pill-warn">身份漂移</span>'
            : `<span class="pill-badge pill-danger">${escapeHtml(g.status)}</span>`;

      row.innerHTML = `
        <div style="min-width:0;flex:1">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <strong>${escapeHtml(g.displayName)}</strong>
            ${roleLabel}
            ${statePill}
          </div>
          <div class="muted-xs mono">${escapeHtml(g.entry.path)}</div>
        </div>
        <div style="display:flex;gap:6px"></div>
      `;
      const acts = row.lastElementChild;
      if (g.status === 'drifted') {
        const btnFix = document.createElement('button');
        btnFix.className = 'btn btn-secondary btn-xs';
        btnFix.type = 'button';
        btnFix.textContent = '重绑';
        btnFix.addEventListener('click', () => fixMemberGrant(g.entry.path, g.entry.kind));
        acts.appendChild(btnFix);
      }
      const btnDel = document.createElement('button');
      btnDel.className = 'btn btn-ghost btn-xs';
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
      grantsWrap.appendChild(row);
    });
  }

  const denies = state.inspected?.denies || [];
  const deniesWrap = $('deniesList');
  if (denies.length === 0) {
    deniesWrap.innerHTML = `<div class="muted-sm">暂无禁止目录。</div>`;
  } else {
    deniesWrap.innerHTML = '';
    denies.forEach((d) => {
      const row = document.createElement('div');
      row.className = 'compact-row';
      row.innerHTML = `
        <div style="min-width:0;flex:1">
          <div style="display:flex;align-items:center;gap:6px">
            <strong>${escapeHtml(d.displayName)}</strong>
            <span class="pill-badge pill-danger">已禁止</span>
          </div>
          <div class="muted-xs mono">${escapeHtml(d.entry.path)}</div>
        </div>
        <button class="btn btn-secondary btn-xs" type="button">解除禁止</button>
      `;
      row.querySelector('button').addEventListener('click', () => {
        state.draftPolicy.denies.splice(d.index, 1);
        syncDraftInspection();
      });
      deniesWrap.appendChild(row);
    });
  }

  renderDrawerMatrix();

  const exe = state.session?.exePath || 'TriBridgePolicyManager.exe';
  const cli = state.session?.cliPath || 'bin\\cli.mjs';
  $('cliSnippetPre').textContent = [
    '# 1. 新建互通组（屏幕直接弹 Windows 确认框，人类点允许即生效）',
    `"${exe}" group-add "E:\\项目A" "E:\\项目B" --from codex --reason "联调接口"`,
    '',
    '# 2. 把新文件夹加入已有互通组 #1',
    `"${exe}" group-add "E:\\项目C" --group 1 --from claude`,
    '',
    '# 3. 查看当前所有互通组（只读，不弹窗）',
    `node "${cli}" status`,
  ].join('\n');

  renderBackupsTab();
}

function renderDrawerMatrix() {
  const wrap = $('matrixWrap');
  const detail = $('matrixDetail');
  detail.classList.add('hidden');
  const matrix = state.inspected?.matrix;
  if (!matrix || matrix.nodes.length === 0) {
    wrap.innerHTML = `<div class="muted-sm">暂无项目节点。</div>`;
    return;
  }
  const table = document.createElement('table');
  table.className = 'matrix-table';
  const thead = document.createElement('thead');
  const hrow = document.createElement('tr');
  hrow.innerHTML = `<th>项目</th>` + matrix.nodes.map((n) => `<th title="${escapeHtml(n.path)}">${escapeHtml(n.displayName)}</th>`).join('');
  thead.appendChild(hrow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  matrix.nodes.forEach((rn, i) => {
    const tr = document.createElement('tr');
    const th = document.createElement('th');
    th.textContent = rn.displayName;
    th.title = rn.path;
    th.style.textAlign = 'left';
    tr.appendChild(th);

    matrix.cells[i].forEach((cell, j) => {
      const cn = matrix.nodes[j];
      const td = document.createElement('td');
      td.className = `matrix-cell cell-${cell.level}`;
      td.textContent = cell.label;
      td.addEventListener('click', () => {
        detail.classList.remove('hidden');
        detail.innerHTML = `<strong>${escapeHtml(rn.displayName)} ↔ ${escapeHtml(cn.displayName)}</strong>：${escapeHtml(cell.reason)}`;
      });
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  wrap.innerHTML = '';
  wrap.appendChild(table);
}

function renderBackupsTab() {
  const wrap = $('backupsList');
  if (state.backups.length === 0) {
    wrap.innerHTML = `<div class="muted-sm">暂无备份快照，首次修改保存时会自动创建。</div>`;
    return;
  }
  wrap.innerHTML = '';
  state.backups.forEach((b) => {
    const row = document.createElement('div');
    row.className = 'compact-row';
    row.innerHTML = `
      <div style="min-width:0;flex:1">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <strong class="mono" style="font-size:12px">${escapeHtml(b.id)}</strong>
          <span class="pill-badge pill-neutral">${escapeHtml(b.reason)}</span>
        </div>
        <div class="muted-xs">${escapeHtml(new Date(b.mtime).toLocaleString())} · ${b.groupsCount} 个互通组 · ${b.grantsCount} 个授权</div>
      </div>
      <button class="btn btn-secondary btn-xs" type="button">回滚</button>
    `;
    row.querySelector('button').addEventListener('click', () => handlePreviewRollback(b.id));
    wrap.appendChild(row);
  });
}

function renderAll() {
  renderHeaderAndBanners();
  renderGroups();
  renderDrawerContent();
}

// === ACTIONS ===

function createNewGroup() {
  if (state.draftPolicy.version !== 2) {
    toast('请先将旧版 v1 策略升级为 v2 草稿', 'warn');
    return;
  }
  state.draftPolicy.communicationGroups.push([]);
  syncDraftInspection();
  toast('已新建空白互通组，请点击“+ 选择文件夹加入”添加项目', 'ok');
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
      toast(`已将 ${baseName(canonical)} 加入互通组 #${groupIndex + 1}（点顶部“保存生效”写入）`, 'ok');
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
    if (existingIdx >= 0) {
      state.draftPolicy.grants[existingIdx] = res.entry;
    } else {
      state.draftPolicy.grants.push(res.entry);
    }
    toast(`已修复 ${baseName(targetPath)} 的目录绑定（点顶部“保存生效”写入）`, 'ok');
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
          ? '选择代码总工作区目录（其下所有项目默认同项目互通）'
          : isDeny
            ? '选择要加入禁止黑名单的目录'
            : '选择要放行的单个项目目录';
      const res = await api('/api/policy/pick-dir', {
        method: 'POST',
        body: { title, kind },
      });
      if (res.cancelled || !res.entry) return;
      entry = res.entry;
    }

    const list = isDeny ? state.draftPolicy.denies : state.draftPolicy.grants;
    const idx = list.findIndex((e) => e.kind === entry.kind && samePath(e.path, entry.path));
    if (idx >= 0) list[idx] = entry;
    else list.push(entry);
    toast('已添加到草稿，记得点击顶部“保存生效”', 'ok');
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
  if (diff.grants.changed.length) lines.push(`<div>• 修复/更新目录绑定 ${diff.grants.changed.length} 项</div>`);
  if (diff.denies.added.length) lines.push(`<div>• 新增禁止目录 ${diff.denies.added.length} 项</div>`);
  if (diff.denies.removed.length) lines.push(`<div>• 解除禁止目录 ${diff.denies.removed.length} 项</div>`);
  if (diff.versionChanged) lines.push(`<div>• 策略格式升级：v${diff.beforeVersion} → v${diff.afterVersion}</div>`);
  if (lines.length === 0) lines.push(`<div class="muted">分组列表结构已更新</div>`);

  $('modalBody').innerHTML = `
    <div class="summary-list">${lines.join('')}</div>
    <div class="muted-xs">保存时将自动把旧版 <code>projects.json</code> 备份到 <code>backups/</code>，再执行原子写入。</div>
    <details class="json-details">
      <summary>展开查看底层 JSON 差异（可选）</summary>
      <div class="diff-grid">
        <pre class="diff-pre mono">${escapeHtml(diff.beforeJson)}</pre>
        <pre class="diff-pre mono">${escapeHtml(diff.afterJson)}</pre>
      </div>
    </details>
  `;

  const footer = $('modalFooter');
  footer.innerHTML = '';
  const btnCancel = document.createElement('button');
  btnCancel.className = 'btn btn-ghost';
  btnCancel.type = 'button';
  btnCancel.textContent = '取消';
  btnCancel.addEventListener('click', closeModal);

  const btnOk = document.createElement('button');
  btnOk.className = 'btn btn-primary';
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
    const res = await api('/api/policy/preview-diff', {
      method: 'POST',
      body: { policy: state.draftPolicy },
    });
    openPlainConfirmModal({
      title: '确认保存跨项目互联配置',
      diff: res.diff,
      confirmLabel: '确认保存并生效',
      onConfirm: async () => {
        const saved = await api('/api/policy/save', {
          method: 'POST',
          body: {
            policy: state.draftPolicy,
            expectedRevision: state.savedRevision,
            reason: 'manual-save',
          },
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
      title: '回滚到历史备份',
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

function setDrawer(open, tab = null) {
  state.drawerOpen = open;
  if (tab) state.activeDrawerTab = tab;
  $('drawerBackdrop').classList.toggle('hidden', !open);
  document.querySelectorAll('.drawer-tab').forEach((el) => {
    el.classList.toggle('active', el.dataset.dtab === state.activeDrawerTab);
  });
  document.querySelectorAll('.drawer-pane').forEach((el) => {
    el.classList.toggle('active', el.id === `dtab-${state.activeDrawerTab}`);
  });
  if (open) renderDrawerContent();
}

function bindEvents() {
  $('btnNewGroup').addEventListener('click', createNewGroup);
  $('btnSave').addEventListener('click', handleSaveClick);
  $('btnDiscard').addEventListener('click', () => {
    state.draftPolicy = structuredClone(state.savedPolicy);
    syncDraftInspection();
    toast('已撤销未保存改动', 'warn');
  });
  $('btnRefreshMain').addEventListener('click', () => loadAll({ preserveDraft: true }).then(() => toast('已刷新', 'ok')));
  $('btnRefreshBackups').addEventListener('click', () => loadAll({ preserveDraft: true }).then(() => toast('已刷新备份列表', 'ok')));

  $('btnUpgradeV2').addEventListener('click', async () => {
    try {
      const res = await api('/api/policy/upgrade-v2', {
        method: 'POST',
        body: { policy: state.draftPolicy },
      });
      state.draftPolicy = res.policy;
      state.inspected = res.inspected;
      setDirty(true);
      renderAll();
      toast('已转为 v2 互通组草稿，点击顶部“保存生效”即可写入', 'ok');
    } catch (error) {
      toast(`升级失败：${error.message}`, 'err');
    }
  });

  $('btnOpenSettings').addEventListener('click', () => setDrawer(true));
  $('btnCloseDrawer').addEventListener('click', () => setDrawer(false));
  $('drawerBackdrop').addEventListener('click', (e) => {
    if (e.target === $('drawerBackdrop')) setDrawer(false);
  });
  $('drawerTabs').querySelectorAll('.drawer-tab').forEach((btn) => {
    btn.addEventListener('click', () => setDrawer(true, btn.dataset.dtab));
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

bindEvents();
loadAll().catch((error) => toast(`加载失败：${error.message}`, 'err'));
