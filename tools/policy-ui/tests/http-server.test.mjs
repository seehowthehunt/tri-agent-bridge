import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPolicyUiServer } from '../server/http-server.mjs';
import { createProjectGate } from '../../../server/project-gate.mjs';
import { sessionRequestRefusal } from '../../../server/card-tickets.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tbpm-http-'));
}

function rawRequest({ port, method = 'GET', urlPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8') : null;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-json response
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('HTTP Server: enforces launch token, HttpOnly cookie, DNS rebinding Host check, Origin/CSRF blocks, and full save/rollback flow', async () => {
  const root = makeTempDir();
  const projA = path.join(root, 'projA');
  const projB = path.join(root, 'projB');
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });

  const policyFile = path.join(root, 'cfg', 'projects.json');
  const app = createPolicyUiServer({
    policyFile,
    folderPicker: async () => ({ cancelled: false, path: projA }),
  });
  const info = await app.listen(0);

  try {
    // 1. Unauthenticated access -> 401
    assert.equal((await rawRequest({ port: info.port, urlPath: '/api/policy' })).status, 401);
    assert.equal((await rawRequest({ port: info.port, urlPath: '/' })).status, 401);

    // 2. DNS rebinding bad Host header -> 403
    const badHost = await rawRequest({
      port: info.port,
      urlPath: `/auth?token=${app.launchToken}`,
      headers: { Host: 'evil.example.com' },
    });
    assert.equal(badHost.status, 403);

    // 3. Valid /auth?token=... sets HttpOnly SameSite=Strict cookie & 302 redirects to /
    const authRes = await rawRequest({ port: info.port, urlPath: `/auth?token=${app.launchToken}` });
    assert.equal(authRes.status, 302);
    assert.equal(authRes.headers.location, '/');
    const setCookie = String(authRes.headers['set-cookie']?.[0] || '');
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    const cookieHeader = setCookie.split(';')[0];

    // 4. Fetch session & CSRF token via cookie + verify icon assets are served with correct MIME types
    const sessRes = await rawRequest({ port: info.port, urlPath: '/api/session', headers: { Cookie: cookieHeader } });
    assert.equal(sessRes.status, 200);
    const csrf = sessRes.json.csrfToken;
    assert.ok(csrf);

    const svgRes = await rawRequest({ port: info.port, urlPath: '/icon.svg', headers: { Cookie: cookieHeader } });
    assert.equal(svgRes.status, 200);
    assert.match(String(svgRes.headers['content-type'] || ''), /image\/svg\+xml/i);
    assert.match(svgRes.text, /<svg/i);

    const icoRes = await rawRequest({ port: info.port, urlPath: '/favicon.ico', headers: { Cookie: cookieHeader } });
    assert.equal(icoRes.status, 200);
    assert.match(String(icoRes.headers['content-type'] || ''), /image\/x-icon/i);

    // 5. Missing CSRF / Cross-Origin / Cross-Site -> 403
    assert.equal(
      (await rawRequest({ port: info.port, method: 'POST', urlPath: '/api/policy/inspect-dir', headers: { Cookie: cookieHeader }, body: { path: projA } })).status,
      403,
    );
    assert.equal(
      (await rawRequest({ port: info.port, method: 'POST', urlPath: '/api/policy/inspect-dir', headers: { Cookie: cookieHeader, 'X-CSRF-Token': csrf, Origin: 'https://evil.site' }, body: { path: projA } })).status,
      403,
    );
    assert.equal(
      (await rawRequest({ port: info.port, method: 'POST', urlPath: '/api/policy/inspect-dir', headers: { Cookie: cookieHeader, 'X-CSRF-Token': csrf, 'Sec-Fetch-Site': 'cross-site' }, body: { path: projA } })).status,
      403,
    );

    // 6. Pick projA + Save initial policy
    const pickA = await rawRequest({
      port: info.port,
      method: 'POST',
      urlPath: '/api/policy/pick-dir',
      headers: { Cookie: cookieHeader, 'X-CSRF-Token': csrf, Origin: info.origin },
      body: { kind: 'project' },
    });
    assert.equal(pickA.status, 200);
    const entryA = pickA.json.entry;

    const save1 = await rawRequest({
      port: info.port,
      method: 'POST',
      urlPath: '/api/policy/save',
      headers: { Cookie: cookieHeader, 'X-CSRF-Token': csrf, Origin: info.origin },
      body: {
        expectedRevision: null,
        policy: { version: 2, grants: [entryA], denies: [], communicationGroups: [] },
      },
    });
    assert.equal(save1.status, 200);

    // 7. Inspect projB + Save group [projA, projB] -> backup created & tri-agent-bridge allows A <-> B
    const inspectB = await rawRequest({
      port: info.port,
      method: 'POST',
      urlPath: '/api/policy/inspect-dir',
      headers: { Cookie: cookieHeader, 'X-CSRF-Token': csrf, Origin: info.origin },
      body: { path: projB, kind: 'project', standalone: false },
    });
    const entryB = inspectB.json.entry;

    const save2 = await rawRequest({
      port: info.port,
      method: 'POST',
      urlPath: '/api/policy/save',
      headers: { Cookie: cookieHeader, 'X-CSRF-Token': csrf, Origin: info.origin },
      body: {
        expectedRevision: save1.json.revision,
        policy: { version: 2, grants: [entryA, entryB], denies: [], communicationGroups: [[entryA.path, entryB.path]] },
      },
    });
    assert.equal(save2.status, 200);
    assert.ok(save2.json.backup);

    const gate = createProjectGate({ TRI_BRIDGE_PROJECT_POLICY: policyFile });
    assert.ok(gate.authorize({ direction: 'to_claude', senderCwd: projA, recipientCwd: projB }));

    // 8. Rollback via API restores rev1 (projA only, no group)
    const rollbackRes = await rawRequest({
      port: info.port,
      method: 'POST',
      urlPath: `/api/backups/${save2.json.backup.id}/rollback`,
      headers: { Cookie: cookieHeader, 'X-CSRF-Token': csrf, Origin: info.origin },
      body: { expectedRevision: save2.json.revision },
    });
    assert.equal(rollbackRes.status, 200);
    assert.equal(rollbackRes.json.policy.communicationGroups.length, 0);
    assert.throws(() => gate.authorize({ direction: 'to_claude', senderCwd: projA, recipientCwd: projB }), /not authorized/i);
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP Server: /api/live SSE keeps server alive across Edge handoff & F5 reload, then auto-shuts down after window close', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tbpm-live-'));
  const policyFile = path.join(root, 'projects.json');
  const app = createPolicyUiServer({
    policyFile,
    backupDir: path.join(root, 'backups'),
    autoExitOnDisconnect: true,
    startupGraceMs: 5000,
    disconnectGraceMs: 180,
    exitOnShutdown: false,
  });

  const info = await app.listen(0);
  let closed = false;
  app.server.once('close', () => {
    closed = true;
  });

  try {
    const authRes = await rawRequest({ port: info.port, urlPath: `/auth?token=${app.launchToken}` });
    assert.equal(authRes.status, 302);
    const cookieHeader = authRes.headers['set-cookie'][0].split(';')[0];

    const openSse = () =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: info.port,
            path: '/api/live',
            method: 'GET',
            headers: { Host: `127.0.0.1:${info.port}`, Cookie: cookieHeader },
          },
          (res) => {
            res.once('data', () => resolve({ req, res }));
          },
        );
        req.on('error', reject);
        req.end();
      });

    // 1. Connect first SSE client, then simulate F5 refresh (disconnect + quick reconnect within grace)
    const conn1 = await openSse();
    conn1.req.destroy();
    await new Promise((r) => setTimeout(r, 50));
    const conn2 = await openSse();
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(closed, false, 'server must stay alive across F5 reload reconnect');

    // 2. Final window close (disconnect without reconnect) triggers graceful auto-shutdown
    conn2.req.destroy();
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(closed, true, 'server must auto-close shortly after last UI window closes');
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP Server: /api/bridge-settings manages auto_start_cards independently of projects.json and unlocks tri-agent-bridge', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tbpm-bs-'));
  const policyFile = path.join(root, 'projects.json');
  const legacyFile = path.join(root, 'legacy', 'config.json');
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  fs.writeFileSync(legacyFile, JSON.stringify({ auto_start_cards: true, allow_all_git: true }), 'utf8');

  const app = createPolicyUiServer({
    policyFile,
    backupDir: path.join(root, 'backups'),
    legacyCardConfigFile: legacyFile,
  });
  const info = await app.listen(0);
  try {
    const authRes = await rawRequest({ port: info.port, urlPath: `/auth?token=${app.launchToken}` });
    const cookieHeader = authRes.headers['set-cookie'][0].split(';')[0];
    const sessRes = await rawRequest({ port: info.port, urlPath: '/api/session', headers: { Cookie: cookieHeader } });
    const csrf = sessRes.json.csrfToken;

    // 1. Before saving bridge-settings.json, detects legacy LocalCardBridge fallback
    const initial = await rawRequest({ port: info.port, urlPath: '/api/bridge-settings', headers: { Cookie: cookieHeader } });
    assert.equal(initial.status, 200);
    assert.equal(initial.json.exists, false);
    assert.equal(initial.json.source, 'legacy-local-card-bridge');
    assert.equal(initial.json.auto_start_cards, true);

    // 2. POST without CSRF blocked
    const noCsrf = await rawRequest({
      port: info.port,
      method: 'POST',
      urlPath: '/api/bridge-settings',
      headers: { Cookie: cookieHeader, Origin: info.origin },
      body: { auto_start_cards: true },
    });
    assert.equal(noCsrf.status, 403);

    // 3. Save auto_start_cards=true -> writes bridge-settings.json (without allow_all_git, without touching projects.json)
    const savedOn = await rawRequest({
      port: info.port,
      method: 'POST',
      urlPath: '/api/bridge-settings',
      headers: { Cookie: cookieHeader, 'X-CSRF-Token': csrf, Origin: info.origin },
      body: { auto_start_cards: true },
    });
    assert.equal(savedOn.status, 200);
    assert.equal(savedOn.json.exists, true);
    assert.equal(savedOn.json.source, 'bridge-settings');
    assert.equal(savedOn.json.auto_start_cards, true);
    assert.equal(fs.existsSync(policyFile), false, 'must not touch or create projects.json');

    const rawSettings = JSON.parse(fs.readFileSync(savedOn.json.file, 'utf8'));
    assert.equal(rawSettings.auto_start_cards, true);
    assert.equal(rawSettings.allow_all_git, undefined, 'must never migrate allow_all_git');

    // 4. Delete legacy LocalCardBridge config -> tri-agent-bridge sessionRequestRefusal STILL succeeds!
    fs.rmSync(path.dirname(legacyFile), { recursive: true, force: true });
    assert.equal(
      sessionRequestRefusal({ extensionRoots: [], home: path.dirname(legacyFile), settingsFile: savedOn.json.file }),
      null,
    );

    // 5. Toggle off -> tri-agent-bridge immediately refuses session requests
    const savedOff = await rawRequest({
      port: info.port,
      method: 'POST',
      urlPath: '/api/bridge-settings',
      headers: { Cookie: cookieHeader, 'X-CSRF-Token': csrf, Origin: info.origin },
      body: { auto_start_cards: false },
    });
    assert.equal(savedOff.status, 200);
    assert.equal(savedOff.json.auto_start_cards, false);
    assert.match(
      sessionRequestRefusal({ extensionRoots: [], home: path.dirname(legacyFile), settingsFile: savedOn.json.file }) || '',
      /auto_start_cards.*off/i,
    );
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP Server: /api/update-check & /api/update-apply enforce CSRF, dirty-tree protection, and Git ff-only update', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tbpm-upd-'));
  const fakeRepo = path.join(root, 'repo');
  const fakeUiRoot = path.join(fakeRepo, 'tools', 'policy-ui');
  fs.mkdirSync(path.join(fakeRepo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(fakeRepo, 'scripts'), { recursive: true });
  fs.mkdirSync(fakeUiRoot, { recursive: true });
  fs.writeFileSync(path.join(fakeRepo, 'scripts', 'install.mjs'), '// stub\n', 'utf8');
  fs.writeFileSync(path.join(fakeRepo, 'package.json'), JSON.stringify({ version: '1.2.5' }), 'utf8');

  let dirty = false;
  let pulled = false;
  const gitCalls = [];
  const fakeExecFile = (cmd, args) => {
    gitCalls.push([cmd, ...args]);
    if (cmd === 'git') {
      const joined = args.join(' ');
      if (joined === 'rev-parse --abbrev-ref HEAD') return 'main\n';
      if (joined === 'rev-parse --short HEAD') return pulled ? 'def5678\n' : 'abc1234\n';
      if (joined === 'rev-parse --short origin/main') return 'def5678\n';
      if (joined === 'status --porcelain') return dirty ? ' M README.md\n' : '';
      if (joined === 'fetch origin main --quiet') return '';
      if (joined === 'rev-list --count HEAD..origin/main') return pulled ? '0\n' : '2\n';
      if (joined.startsWith('log -n 5')) return 'def5678 feat: latest\nbbb2222 fix: prev\n';
      if (joined === 'pull --ff-only origin main') {
        pulled = true;
        return 'Fast-forward\n';
      }
    }
    return '';
  };

  const app = createPolicyUiServer({
    policyFile: path.join(root, 'projects.json'),
    backupDir: path.join(root, 'backups'),
    homeDir: root,
    policyUiRoot: fakeUiRoot,
    appVersion: '1.2.0',
    gitExecFile: fakeExecFile,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        tag_name: 'v1.2.5',
        name: 'v1.2.5',
        html_url: 'https://github.com/seehowthehunt/tri-agent-bridge/releases/tag/v1.2.5',
        published_at: '2027-01-05T00:00:00Z',
      }),
    }),
  });
  const info = await app.listen(0);
  try {
    const authRes = await rawRequest({ port: info.port, urlPath: `/auth?token=${app.launchToken}` });
    const cookieHeader = authRes.headers['set-cookie'][0].split(';')[0];

    const sessRes = await rawRequest({ port: info.port, urlPath: '/api/session', headers: { Cookie: cookieHeader } });
    assert.equal(sessRes.status, 200);
    assert.equal(sessRes.json.appVersion, '1.2.0');
    assert.equal(sessRes.json.gitUpdateSupported, true);
    const csrf = sessRes.json.csrfToken;

    // 1. Check detects 2 commits behind on origin/main and allows Git apply
    const upd = await rawRequest({ port: info.port, urlPath: '/api/update-check', headers: { Cookie: cookieHeader } });
    assert.equal(upd.status, 200);
    assert.equal(upd.json.ok, true);
    assert.equal(upd.json.mode, 'git');
    assert.equal(upd.json.commits_behind, 2);
    assert.equal(upd.json.can_apply_git, true);
    assert.equal(upd.json.latest_version, '1.2.5');

    // 2. POST /api/update-apply without CSRF must be blocked (403)
    const noCsrf = await rawRequest({
      port: info.port,
      method: 'POST',
      urlPath: '/api/update-apply',
      headers: { Cookie: cookieHeader, Origin: info.origin },
      body: { syncBridge: true },
    });
    assert.equal(noCsrf.status, 403);

    // 3. Dirty working tree must refuse Git apply (409)
    dirty = true;
    const dirtyRes = await rawRequest({
      port: info.port,
      method: 'POST',
      urlPath: '/api/update-apply',
      headers: { Cookie: cookieHeader, 'X-CSRF-Token': csrf, Origin: info.origin },
      body: { syncBridge: true },
    });
    assert.equal(dirtyRes.status, 409);
    assert.equal(dirtyRes.json.code, 'WORKING_TREE_DIRTY');

    // 4. Clean working tree succeeds with git pull --ff-only origin main
    dirty = false;
    const applied = await rawRequest({
      port: info.port,
      method: 'POST',
      urlPath: '/api/update-apply',
      headers: { Cookie: cookieHeader, 'X-CSRF-Token': csrf, Origin: info.origin },
      body: { syncBridge: true },
    });
    assert.equal(applied.status, 200);
    assert.equal(applied.json.ok, true);
    assert.equal(applied.json.updated, true);
    assert.equal(applied.json.before_commit, 'abc1234');
    assert.equal(applied.json.after_commit, 'def5678');
    assert.ok(gitCalls.some((c) => c.join(' ') === 'git pull --ff-only origin main'));
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
