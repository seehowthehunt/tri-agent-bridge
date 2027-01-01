// Hardened localhost-only HTTP API & static UI server for Tri-Bridge Policy Manager.
//
// Security controls:
// - Strictly binds to 127.0.0.1 on an ephemeral random port (default 0).
// - Enforces exact `Host: 127.0.0.1:<port>` check (blocks DNS rebinding).
// - Requires 256-bit CSPRNG launch token exchanged via `/auth?token=...` into an
//   `HttpOnly; SameSite=Strict` session cookie (immediately scrubbed from URL via 302 redirect).
// - Enforces `X-CSRF-Token`, exact `Origin`, and `Sec-Fetch-Site` validation on all state-changing calls.
// - Applies strict CSP, X-Frame-Options: DENY, X-Content-Type-Options: nosniff, Referrer-Policy: no-referrer.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickNativeFolder } from '../lib/folder-picker.mjs';
import {
  buildPolicyEntry,
  diffPolicies,
  inspectDirectory,
  inspectPolicy,
  parseProjectPolicy,
  resolvePolicyPath,
  upgradeV1ToV2,
} from '../lib/policy-core.mjs';
import { BridgeSettingsStore } from '../lib/bridge-settings.mjs';
import { PolicyStore } from '../lib/policy-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, '..', 'ui');
const COOKIE_NAME = 'tbpm_session';
const MAX_BODY_BYTES = 512 * 1024;
const GITHUB_REPO = 'seehowthehunt/tri-agent-bridge';
const GITHUB_RELEASES_URL = `https://github.com/${GITHUB_REPO}/releases`;
const GITHUB_LATEST_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;

function readLocalAppVersion(appRoot) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {
    // ignore
  }
  return '1.2.0';
}

export function compareSemver(a, b) {
  const parse = (v) =>
    String(v || '')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export async function checkPolicyUiGithubUpdate({
  currentVersion = '1.2.0',
  fetchImpl = globalThis.fetch,
  timeoutMs = 5000,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      current_version: currentVersion,
      release_url: GITHUB_RELEASES_URL,
      error: 'Fetch API is unavailable in this Node runtime.',
    };
  }
  try {
    const resp = await fetchImpl(GITHUB_LATEST_API, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `tri-bridge-policy-ui/${currentVersion}`,
      },
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    if (!resp.ok) {
      // Fallback for shared/VPN IPs hitting unauthenticated api.github.com 60/hr rate limit
      const webResp = await fetchImpl(`${GITHUB_RELEASES_URL}/latest`, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': `tri-bridge-policy-ui/${currentVersion}` },
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      const loc = webResp?.headers?.get?.('location') || webResp?.url || '';
      const tagMatch = /\/releases\/tag\/([^/?#]+)/i.exec(loc);
      if (tagMatch) {
        const rawTag = decodeURIComponent(tagMatch[1]).trim();
        const latestVersion = rawTag.replace(/^v/i, '');
        const safeUrl = loc.startsWith(`https://github.com/${GITHUB_REPO}/`) ? loc : `${GITHUB_RELEASES_URL}/tag/${encodeURIComponent(rawTag)}`;
        return {
          ok: true,
          current_version: currentVersion,
          latest_version: latestVersion || currentVersion,
          tag_name: rawTag || `v${currentVersion}`,
          has_update: Boolean(latestVersion) && compareSemver(latestVersion, currentVersion) > 0,
          release_url: safeUrl,
          published_at: null,
          release_name: rawTag || null,
        };
      }
      return {
        ok: false,
        current_version: currentVersion,
        release_url: GITHUB_RELEASES_URL,
        error: `GitHub API returned HTTP ${resp.status}`,
      };
    }
    const data = await resp.json();
    const rawTag = typeof data?.tag_name === 'string' ? data.tag_name.trim() : '';
    const latestVersion = rawTag.replace(/^v/i, '');
    const rawUrl = typeof data?.html_url === 'string' ? data.html_url.trim() : '';
    const safeUrl = rawUrl.startsWith(`https://github.com/${GITHUB_REPO}/`) ? rawUrl : GITHUB_RELEASES_URL;
    const hasUpdate = Boolean(latestVersion) && compareSemver(latestVersion, currentVersion) > 0;
    return {
      ok: true,
      current_version: currentVersion,
      latest_version: latestVersion || currentVersion,
      tag_name: rawTag || `v${currentVersion}`,
      has_update: hasUpdate,
      release_url: safeUrl,
      published_at: typeof data?.published_at === 'string' ? data.published_at : null,
      release_name: typeof data?.name === 'string' ? data.name.trim() : rawTag || null,
    };
  } catch (err) {
    return {
      ok: false,
      current_version: currentVersion,
      release_url: GITHUB_RELEASES_URL,
      error: err?.message || 'Unable to reach GitHub Releases API',
    };
  }
}

const STATIC_FILES = new Map([
  ['/', { file: 'index.html', mime: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', mime: 'text/html; charset=utf-8' }],
  ['/styles.css', { file: 'styles.css', mime: 'text/css; charset=utf-8' }],
  ['/app.js', { file: 'app.js', mime: 'application/javascript; charset=utf-8' }],
  ['/icon.svg', { file: 'icon.svg', mime: 'image/svg+xml; charset=utf-8' }],
  ['/favicon.ico', { file: 'favicon.ico', mime: 'image/x-icon' }],
]);

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(header) {
  const map = new Map();
  if (typeof header !== 'string' || !header) return map;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
  }
  return map;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function securityHeaders() {
  return {
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  };
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...securityHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    ...extraHeaders,
  });
  res.end(body);
}

function sendLockedHtml(res) {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>访问受限 - Tri-Bridge Policy Manager</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .card { max-width: 460px; padding: 28px; border-radius: 14px; background: #1e293b; border: 1px solid #334155; }
    h1 { margin: 0 0 10px; font-size: 19px; color: #f8fafc; }
    p { margin: 0; line-height: 1.6; color: #94a3b8; font-size: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>需要有效启动令牌才能访问</h1>
    <p>请通过双击 <code>TriBridgePolicyManager.exe</code> 打开本机管理窗口。</p>
  </div>
</body>
</html>`;
  res.writeHead(401, {
    ...securityHeaders(),
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html, 'utf8'),
  });
  res.end(html);
}

export function createPolicyUiServer(options = {}) {
  const env = options.env || process.env;
  const resolved = options.policyFile
    ? { file: path.resolve(options.policyFile), source: 'cli-flag' }
    : resolvePolicyPath(env, options.homeDir);

  const store = new PolicyStore(resolved.file, { backupDir: options.backupDir || null });
  const bridgeSettingsStore = new BridgeSettingsStore(resolved.file, {
    legacyConfigFile: options.legacyCardConfigFile,
  });
  const folderPicker = options.folderPicker || pickNativeFolder;
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  const launchToken = options.launchToken || crypto.randomBytes(32).toString('base64url');
  const sessionToken = crypto.randomBytes(32).toString('base64url');
  const csrfToken = crypto.randomBytes(32).toString('base64url');
  const uiDir = options.uiDir || UI_DIR;
  const appRoot = path.resolve(__dirname, '..');
  const appVersion = options.appVersion || readLocalAppVersion(appRoot);
  const autoExitOnDisconnect = Boolean(options.autoExitOnDisconnect);
  const startupGraceMs = Number.isFinite(options.startupGraceMs) ? options.startupGraceMs : 60000;
  const disconnectGraceMs = Number.isFinite(options.disconnectGraceMs) ? options.disconnectGraceMs : 1500;

  let boundPort = null;
  let shuttingDown = false;
  let startupTimer = null;
  let disconnectTimer = null;
  const liveClients = new Set();

  const clearLifecycleTimers = () => {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (disconnectTimer) {
      clearTimeout(disconnectTimer);
      disconnectTimer = null;
    }
  };

  const triggerGracefulShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearLifecycleTimers();
    for (const client of liveClients) {
      try {
        clearInterval(client.pingTimer);
        client.res.end();
      } catch {
        // ignore
      }
    }
    liveClients.clear();
    server.close(() => {
      if (options.exitOnShutdown) process.exit(0);
    });
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  };

  const expectedHost = () => `127.0.0.1:${boundPort}`;
  const expectedOrigin = () => `http://127.0.0.1:${boundPort}`;

  const isAuthenticated = (req) => {
    const cookies = parseCookies(req.headers.cookie);
    if (safeEqual(cookies.get(COOKIE_NAME), sessionToken)) return true;
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
      return safeEqual(auth.slice(7).trim(), launchToken);
    }
    return false;
  };

  const assertHostHeader = (req) => {
    const host = req.headers.host;
    if (typeof host !== 'string' || host.toLowerCase() !== expectedHost()) {
      throw Object.assign(new Error('Invalid Host header (DNS rebinding protection)'), { statusCode: 403 });
    }
  };

  const assertCsrfAndOrigin = (req) => {
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== expectedOrigin()) {
      throw Object.assign(new Error('Cross-origin request blocked'), { statusCode: 403 });
    }
    const fetchSite = req.headers['sec-fetch-site'];
    if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      throw Object.assign(new Error('Cross-site fetch blocked'), { statusCode: 403 });
    }
    const headerCsrf = req.headers['x-csrf-token'];
    if (!safeEqual(String(headerCsrf || ''), csrfToken)) {
      throw Object.assign(new Error('Missing or invalid CSRF token'), { statusCode: 403 });
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      assertHostHeader(req);

      const url = new URL(req.url || '/', expectedOrigin());
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'GET' && pathname === '/auth') {
        const provided = url.searchParams.get('token') || '';
        if (!safeEqual(provided, launchToken)) {
          sendLockedHtml(res);
          return;
        }
        res.writeHead(302, {
          ...securityHeaders(),
          'Set-Cookie': `${COOKIE_NAME}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`,
          Location: '/',
        });
        res.end();
        return;
      }

      if (!isAuthenticated(req)) {
        if (pathname.startsWith('/api/')) {
          sendJson(res, 401, { error: 'Unauthorized: valid launch token or session cookie required' });
        } else {
          sendLockedHtml(res);
        }
        return;
      }

      if (method === 'GET' && STATIC_FILES.has(pathname)) {
        const entry = STATIC_FILES.get(pathname);
        const content = fs.readFileSync(path.join(uiDir, entry.file));
        res.writeHead(200, {
          ...securityHeaders(),
          'Content-Type': entry.mime,
          'Content-Length': content.length,
        });
        res.end(content);
        return;
      }

      if (!pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }

      if (method === 'POST' || method === 'PUT' || method === 'DELETE' || method === 'PATCH') {
        assertCsrfAndOrigin(req);
      }

      if (method === 'GET' && pathname === '/api/session') {
        const current = store.readCurrent();
        sendJson(res, 200, {
          csrfToken,
          appVersion,
          repoUrl: GITHUB_RELEASES_URL,
          policyFile: resolved.file,
          policySource: resolved.source,
          bridgeSettingsFile: bridgeSettingsStore.settingsFile,
          backupDir: store.backupDir,
          exePath: path.join(appRoot, 'TriBridgePolicyManager.exe'),
          cliPath: path.join(appRoot, 'bin', 'cli.mjs'),
          exists: current.exists,
          revision: current.revision,
          version: current.policy.version,
          serverPid: process.pid,
          platform: process.platform,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/update-check') {
        const result = await checkPolicyUiGithubUpdate({ currentVersion: appVersion, fetchImpl });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/policy') {
        const current = store.readCurrent();
        const inspected = inspectPolicy(current.policy, { env });
        sendJson(res, 200, {
          exists: current.exists,
          file: current.file,
          revision: current.revision,
          bytes: current.bytes,
          policy: current.policy,
          inspected,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/policy/inspect-dir') {
        const body = await readJsonBody(req);
        const targetPath = String(body.path || '').trim();
        const kind = body.kind === 'parent' ? 'parent' : 'project';
        const standalone = body.standalone === false ? false : undefined;
        const inspected = inspectDirectory(targetPath, { env });
        const entry = inspected.exists && inspected.isDirectory ? buildPolicyEntry(targetPath, { kind, standalone, env }) : null;
        sendJson(res, 200, { inspected, entry });
        return;
      }

      if (method === 'POST' && pathname === '/api/policy/pick-dir') {
        const body = await readJsonBody(req);
        const picked = await folderPicker({
          initialPath: typeof body.initialPath === 'string' ? body.initialPath : '',
          title: typeof body.title === 'string' ? body.title : '选择项目目录',
        });
        if (picked.cancelled || !picked.path) {
          sendJson(res, 200, { cancelled: true, path: null, inspected: null, entry: null });
          return;
        }
        const kind = body.kind === 'parent' ? 'parent' : 'project';
        const inspected = inspectDirectory(picked.path, { env });
        const entry = inspected.exists && inspected.isDirectory ? buildPolicyEntry(picked.path, { kind, env }) : null;
        sendJson(res, 200, { cancelled: false, path: picked.path, inspected, entry });
        return;
      }

      if (method === 'POST' && pathname === '/api/policy/preview-diff') {
        const body = await readJsonBody(req);
        const current = store.readCurrent();
        let validated;
        try {
          validated = parseProjectPolicy(body.policy).policy;
        } catch (error) {
          sendJson(res, 400, { valid: false, error: error.message });
          return;
        }
        const diff = diffPolicies(current.policy, validated, { env });
        const inspected = inspectPolicy(validated, { env });
        sendJson(res, 200, {
          valid: true,
          bytes: Buffer.byteLength(`${JSON.stringify(validated, null, 2)}\n`, 'utf8'),
          diff,
          inspected,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/policy/upgrade-v2') {
        const body = await readJsonBody(req);
        const current = store.readCurrent();
        const upgraded = upgradeV1ToV2(body.policy || current.policy);
        const diff = diffPolicies(current.policy, upgraded, { env });
        const inspected = inspectPolicy(upgraded, { env });
        sendJson(res, 200, { policy: upgraded, diff, inspected });
        return;
      }

      if (method === 'POST' && pathname === '/api/policy/save') {
        const body = await readJsonBody(req);
        if (!body.policy || typeof body.policy !== 'object') {
          sendJson(res, 400, { error: 'Missing policy payload' });
          return;
        }
        const written = store.writeAtomic(body.policy, {
          expectedRevision: body.expectedRevision,
          reason: typeof body.reason === 'string' ? body.reason : 'manual-save',
        });
        const inspected = inspectPolicy(written.policy, { env });
        sendJson(res, 200, { ...written, inspected });
        return;
      }

      if (method === 'GET' && pathname === '/api/bridge-settings') {
        sendJson(res, 200, bridgeSettingsStore.read());
        return;
      }

      if (method === 'POST' && pathname === '/api/bridge-settings') {
        const body = await readJsonBody(req);
        if (typeof body.auto_start_cards !== 'boolean') {
          sendJson(res, 400, { error: 'auto_start_cards must be a boolean' });
          return;
        }
        const saved = bridgeSettingsStore.write({ auto_start_cards: body.auto_start_cards });
        sendJson(res, 200, saved);
        return;
      }

      if (method === 'GET' && pathname === '/api/backups') {
        sendJson(res, 200, { backups: store.listBackups() });
        return;
      }

      const backupMatch = /^\/api\/backups\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && backupMatch) {
        const id = decodeURIComponent(backupMatch[1]);
        const current = store.readCurrent();
        const backup = store.readBackup(id);
        const diff = diffPolicies(current.policy, backup.policy, { env });
        sendJson(res, 200, { backup: { id: backup.id, revision: backup.revision, policy: backup.policy }, diff });
        return;
      }

      const rollbackMatch = /^\/api\/backups\/([^/]+)\/rollback$/.exec(pathname);
      if (method === 'POST' && rollbackMatch) {
        const id = decodeURIComponent(rollbackMatch[1]);
        const body = await readJsonBody(req);
        const written = store.rollback(id, { expectedRevision: body.expectedRevision });
        const inspected = inspectPolicy(written.policy, { env });
        sendJson(res, 200, { ...written, inspected });
        return;
      }

      if (method === 'GET' && pathname === '/api/live') {
        clearLifecycleTimers();
        res.writeHead(200, {
          ...securityHeaders(),
          'Content-Type': 'text/event-stream; charset=utf-8',
          Connection: 'keep-alive',
        });
        res.write(': connected\n\n');
        const pingTimer = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            // ignore
          }
        }, 15000);
        pingTimer.unref?.();
        const client = { res, pingTimer };
        liveClients.add(client);

        let cleaned = false;
        const onDisconnect = () => {
          if (cleaned) return;
          cleaned = true;
          clearInterval(pingTimer);
          liveClients.delete(client);
          if (autoExitOnDisconnect && !shuttingDown && liveClients.size === 0) {
            if (disconnectTimer) clearTimeout(disconnectTimer);
            disconnectTimer = setTimeout(triggerGracefulShutdown, disconnectGraceMs);
          }
        };
        req.on('close', onDisconnect);
        res.on('close', onDisconnect);
        return;
      }

      if (method === 'POST' && pathname === '/api/shutdown') {
        sendJson(res, 200, { shuttingDown: true });
        setTimeout(triggerGracefulShutdown, 120);
        return;
      }

      sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
    } catch (error) {
      const code = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      sendJson(res, code, {
        error: error?.message || 'Internal server error',
        code: error?.code || undefined,
      });
    }
  });

  return {
    server,
    launchToken,
    csrfToken,
    store,
    bridgeSettingsStore,
    policyFile: resolved.file,
    async listen(port = 0) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          const addr = server.address();
          boundPort = typeof addr === 'object' && addr ? addr.port : port;
          resolve();
        });
      });
      if (autoExitOnDisconnect && liveClients.size === 0 && !shuttingDown) {
        startupTimer = setTimeout(triggerGracefulShutdown, startupGraceMs);
      }
      return {
        host: '127.0.0.1',
        port: boundPort,
        origin: `http://127.0.0.1:${boundPort}`,
        authUrl: `http://127.0.0.1:${boundPort}/auth?token=${launchToken}`,
      };
    },
    async close() {
      shuttingDown = true;
      clearLifecycleTimers();
      for (const client of liveClients) {
        try {
          clearInterval(client.pingTimer);
          client.res.end();
        } catch {
          // ignore
        }
      }
      liveClients.clear();
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });
    },
  };
}
