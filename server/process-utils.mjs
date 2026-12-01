import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const IS_WINDOWS = process.platform === 'win32';
export const DEFAULT_MAX_OUTPUT_BYTES = 65536;
const INTERNAL_BUFFER_CAP = 4 * 1024 * 1024;

export function truncateText(text, maxBytes = DEFAULT_MAX_OUTPUT_BYTES) {
  if (!text) return { text: '', truncated: false, totalBytes: 0 };
  const buf = Buffer.from(String(text), 'utf8');
  if (buf.length <= maxBytes) {
    return { text: String(text), truncated: false, totalBytes: buf.length };
  }
  const notice = `\n\n...[truncated: output exceeded ${maxBytes} bytes (total ${buf.length} bytes)]`;
  const sliceLen = Math.max(0, maxBytes - Buffer.byteLength(notice, 'utf8'));
  return {
    text: buf.subarray(0, sliceLen).toString('utf8') + notice,
    truncated: true,
    totalBytes: buf.length,
  };
}

function findExecutableOnPath(cmdName, env = process.env) {
  if (!cmdName) return null;
  if (cmdName.includes(path.sep) || cmdName.includes('/') || path.isAbsolute(cmdName)) {
    const resolved = path.resolve(cmdName);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) return resolved;
    if (IS_WINDOWS) {
      for (const ext of ['.exe', '.cmd', '.bat', '.ps1', '.mjs', '.js']) {
        if (fs.existsSync(resolved + ext) && fs.statSync(resolved + ext).isFile()) {
          return resolved + ext;
        }
      }
    }
    return null;
  }

  const pathEnv = env.PATH || env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = IS_WINDOWS ? ['.exe', '.cmd', '.bat', '.ps1', '.com', ''] : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmdName + ext);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // ignore inaccessible PATH entries
      }
    }
  }
  return null;
}

const CODEX_WIN_PLATFORMS = {
  x64: ['codex-win32-x64', 'x86_64-pc-windows-msvc'],
  arm64: ['codex-win32-arm64', 'aarch64-pc-windows-msvc'],
};
const VOLTA_SOURCE_DIRS = ['', '5', 'lib'];

export function resolveNativeCodexBinary(shimOrScriptPath, arch = process.arch) {
  if (!IS_WINDOWS || !shimOrScriptPath) return null;
  const candidateRoots = [];
  const dir = path.dirname(shimOrScriptPath);
  const ext = path.extname(shimOrScriptPath).toLowerCase();

  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    candidateRoots.push(path.dirname(path.dirname(shimOrScriptPath)));
  } else {
    try {
      const content = fs.readFileSync(shimOrScriptPath, 'utf8');
      const launcher = /"((?:%~?dp0%?|\$basedir|[A-Za-z]:)[^"\r\n]*[\\/]codex\.js)"/i.exec(content)?.[1];
      if (launcher) {
        const normalized = path.normalize(launcher.replace(/^(?:%~?dp0%?|\$basedir)/i, dir));
        candidateRoots.push(path.dirname(path.dirname(normalized)));
      }
      if (/\bvolta run\b/i.test(content) && path.basename(dir).toLowerCase() === 'bin') {
        const image = path.join(path.dirname(dir), 'tools', 'image', 'packages', '@openai', 'codex');
        for (const sub of VOLTA_SOURCE_DIRS) {
          candidateRoots.push(path.join(image, sub, 'node_modules', '@openai', 'codex'));
        }
      }
    } catch {
      // fall through
    }
    candidateRoots.push(path.join(dir, 'node_modules', '@openai', 'codex'));
  }

  const orderedTargets = [arch, ...Object.keys(CODEX_WIN_PLATFORMS).filter((k) => k !== arch)]
    .filter((k) => CODEX_WIN_PLATFORMS[k])
    .map((k) => CODEX_WIN_PLATFORMS[k]);

  for (const root of candidateRoots) {
    let cursor;
    try {
      cursor = fs.realpathSync(root);
    } catch {
      cursor = root;
    }
    for (let depth = 0; depth < 8; depth++) {
      if (path.basename(cursor) !== 'node_modules') {
        for (const [pkgName, triple] of orderedTargets) {
          const exePath = path.join(
            cursor,
            'node_modules',
            '@openai',
            pkgName,
            'vendor',
            triple,
            'bin',
            'codex.exe',
          );
          if (fs.existsSync(exePath) && fs.statSync(exePath).isFile()) {
            return exePath;
          }
        }
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }
  return null;
}

/**
 * Unwrap Antigravity's `agentapi.bat` shim (or ANTIGRAVITY_AGENTAPI_EXE) into a direct
 * zero-shell native executable spec so Node never uses shell: true.
 */
export function resolveAgentApiSpec(env = process.env) {
  const candidates = [
    env.ANTIGRAVITY_AGENTAPI_EXE,
    env.ANTIGRAVITY_APP_DATA_DIR
      ? path.join(env.ANTIGRAVITY_APP_DATA_DIR, 'bin', IS_WINDOWS ? 'agentapi.bat' : 'agentapi')
      : null,
    findExecutableOnPath('agentapi', env),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const ext = path.extname(candidate).toLowerCase();
    const base = path.basename(candidate).toLowerCase();

    if (ext === '.exe' || (!IS_WINDOWS && ext === '')) {
      const needsSubcmd = base.startsWith('language_server');
      return {
        command: candidate,
        prefixArgs: needsSubcmd ? ['agentapi'] : [],
        resolvedPath: candidate,
        kind: 'native-binary',
      };
    }

    if (IS_WINDOWS && (ext === '.bat' || ext === '.cmd')) {
      try {
        const content = fs.readFileSync(candidate, 'utf8');
        const match = /"([^"\r\n]+\.exe)"(?:\s+([a-z0-9_-]+))?/i.exec(content);
        if (match && fs.existsSync(match[1])) {
          const exe = match[1];
          const sub = match[2] && match[2] !== '%*' ? [match[2]] : [];
          return {
            command: exe,
            prefixArgs: sub,
            resolvedPath: exe,
            shimPath: candidate,
            kind: 'unwrapped-bat-exe',
          };
        }
      } catch {
        // continue
      }
    }
  }
  return null;
}

/**
 * Resolve Codex to a direct native executable without ever falling back to `shell: true` (M4).
 */
export function resolveCodexSpec(env = process.env) {
  const target = env.TRI_BRIDGE_CODEX_BIN || env.CODEX_CLAUDE_BRIDGE_CODEX_BIN || 'codex';
  const found = findExecutableOnPath(target, env);
  if (!found) return null;

  const ext = path.extname(found).toLowerCase();
  if (IS_WINDOWS && (ext === '.cmd' || ext === '.bat' || ext === '.ps1' || ext === '.js' || ext === '.mjs')) {
    const nativeExe = resolveNativeCodexBinary(found);
    if (nativeExe) {
      return {
        command: nativeExe,
        prefixArgs: [],
        resolvedPath: nativeExe,
        shimPath: found,
        kind: 'native-vendored-binary',
      };
    }
    // Never fall back to shell: true for .cmd/.bat (breaks on paths with spaces & injection risks)
    if (ext === '.cmd' || ext === '.bat') {
      return null;
    }
  }
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    return {
      command: process.execPath,
      prefixArgs: [found],
      resolvedPath: found,
      kind: 'node-script',
    };
  }
  if (IS_WINDOWS && ext === '.ps1') {
    return null;
  }
  return {
    command: found,
    prefixArgs: [],
    resolvedPath: found,
    kind: 'binary',
  };
}

export function killProcessTree(pid) {
  if (!pid) return;
  try {
    if (IS_WINDOWS) {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.unref();
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        process.kill(pid, 'SIGKILL');
      }
    }
  } catch {
    // ignore
  }
}

export function runProcess(spec, args = [], options = {}) {
  const {
    cwd = process.cwd(),
    env = process.env,
    stdinText = null,
    timeoutMs = 30000,
  } = options;

  const startTime = Date.now();
  const fullArgs = [...(spec.prefixArgs || []), ...args];

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdoutLen = 0;
    let stderrLen = 0;
    const stdoutChunks = [];
    const stderrChunks = [];

    // Strictly never use shell: true (M4)
    const child = spawn(spec.command, fullArgs, {
      cwd,
      env: { ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              child.kill('SIGTERM');
            } catch {
              // ignore
            }
            killProcessTree(child.pid);
          }, timeoutMs)
        : null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        ...result,
        durationMs: Date.now() - startTime,
        timedOut,
      });
    };

    child.stdout.on('data', (chunk) => {
      if (stdoutLen < INTERNAL_BUFFER_CAP) {
        const rem = INTERNAL_BUFFER_CAP - stdoutLen;
        stdoutChunks.push(chunk.length > rem ? chunk.subarray(0, rem) : chunk);
        stdoutLen += chunk.length;
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderrLen < INTERNAL_BUFFER_CAP) {
        const rem = INTERNAL_BUFFER_CAP - stderrLen;
        stderrChunks.push(chunk.length > rem ? chunk.subarray(0, rem) : chunk);
        stderrLen += chunk.length;
      }
    });

    child.on('error', (err) => {
      finish({
        exitCode: -1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        spawnError: err.message,
      });
    });

    child.on('close', (code) => {
      finish({
        exitCode: typeof code === 'number' ? code : -1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        spawnError: null,
      });
    });

    if (child.stdin) {
      child.stdin.on('error', () => {});
      if (stdinText !== null && stdinText !== undefined) {
        child.stdin.end(String(stdinText), 'utf8');
      } else {
        child.stdin.end();
      }
    }
  });
}

export function validateDirectory(dirPath, label = 'cwd') {
  if (!dirPath) throw new Error(`${label} is required and must be an absolute existing directory.`);
  if (!path.isAbsolute(dirPath)) {
    throw new Error(`Invalid ${label}: must be an absolute path (${dirPath})`);
  }
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Invalid ${label}: path must be a real non-symlinked directory (${dirPath})`);
  }
  return fs.realpathSync.native(dirPath);
}
