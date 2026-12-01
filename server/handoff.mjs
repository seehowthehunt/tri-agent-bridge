import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic, writeJsonAtomic } from './file-utils.mjs';
import { validateDirectory } from './process-utils.mjs';

const HANDOFF_REL_DIR = path.join('.tri-agent-bridge', 'handoff');

function sanitizeId(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || `handoff-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
}

function assertRealDirectoryChain(rootReal, relSegments) {
  let cursor = rootReal;
  for (const seg of relSegments) {
    cursor = path.join(cursor, seg);
    if (fs.existsSync(cursor)) {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Handoff path contains symlink or non-directory: ${cursor}`);
      }
      const real = fs.realpathSync.native(cursor);
      if (path.relative(real, cursor) !== '') {
        throw new Error(`Handoff directory resolved outside workspace root: ${cursor}`);
      }
    }
  }
  return cursor;
}

function renderMarkdown(doc) {
  const lines = [
    `# Handoff: ${doc.title || doc.id}`,
    '',
    `- **ID**: \`${doc.id}\``,
    `- **From**: \`${doc.from_tool}\``,
    `- **To**: \`${doc.to_tool}\``,
    `- **Status**: \`${doc.status}\``,
    `- **Updated**: ${doc.updated_at}`,
  ];
  if (doc.session_id) lines.push(`- **Linked Session**: \`${doc.session_id}\``);
  lines.push('', '## Summary', '', doc.summary || '(no summary)', '');

  if (Array.isArray(doc.files) && doc.files.length > 0) {
    lines.push('## Key Files', '');
    for (const f of doc.files) lines.push(`- \`${f}\``);
    lines.push('');
  }
  if (Array.isArray(doc.next_steps) && doc.next_steps.length > 0) {
    lines.push('## Next Steps', '');
    for (const step of doc.next_steps) lines.push(`- [ ] ${step}`);
    lines.push('');
  }
  if (doc.notes) lines.push('## Notes', '', doc.notes, '');
  return lines.join('\n');
}

/**
 * Hardened handoff store (H6):
 * - Rejects symlink/junction directories in `.tri-agent-bridge/handoff/`.
 * - Writes both `.json` and `.md` atomically via writeJsonAtomic / writeFileAtomic.
 */
export class HandoffStore {
  getDir(cwd) {
    const rootReal = validateDirectory(cwd, 'cwd');
    return assertRealDirectoryChain(rootReal, ['.tri-agent-bridge', 'handoff']);
  }

  write(params = {}) {
    const dir = this.getDir(params.cwd);
    fs.mkdirSync(dir, { recursive: true });
    // Re-verify after creation
    const verifiedDir = this.getDir(params.cwd);

    const id = sanitizeId(params.id || params.title);
    const jsonPath = path.join(verifiedDir, `${id}.json`);
    const mdPath = path.join(verifiedDir, `${id}.md`);

    let existing = null;
    if (fs.existsSync(jsonPath)) {
      const stat = fs.lstatSync(jsonPath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error(`Refusing to read symlinked handoff file: ${jsonPath}`);
      }
      try {
        existing = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      } catch {
        existing = null;
      }
    }

    const now = new Date().toISOString();
    const doc = {
      id,
      title: params.title || existing?.title || id,
      from_tool: params.from_tool || existing?.from_tool || 'antigravity',
      to_tool: params.to_tool || existing?.to_tool || 'codex',
      status: params.status || existing?.status || 'open',
      session_id: params.session_id || existing?.session_id || null,
      summary: params.summary !== undefined ? String(params.summary) : existing?.summary || '',
      files: Array.isArray(params.files) ? params.files.map(String) : existing?.files || [],
      next_steps: Array.isArray(params.next_steps)
        ? params.next_steps.map(String)
        : existing?.next_steps || [],
      notes: params.notes !== undefined ? String(params.notes) : existing?.notes || '',
      created_at: existing?.created_at || now,
      updated_at: now,
    };

    writeJsonAtomic(jsonPath, doc);
    writeFileAtomic(mdPath, renderMarkdown(doc));

    return { ok: true, handoff: doc, json_path: jsonPath, markdown_path: mdPath };
  }

  read(params = {}) {
    const dir = this.getDir(params.cwd);
    if (!fs.existsSync(dir)) return { ok: false, error: `No handoff directory found at ${dir}` };

    let id = params.id ? sanitizeId(params.id) : null;
    if (!id) {
      const items = this.list({ cwd: params.cwd, limit: 1 }).items;
      if (items.length === 0) return { ok: false, error: 'No handoff documents found.' };
      id = items[0].id;
    }

    const jsonPath = path.join(dir, `${id}.json`);
    if (!fs.existsSync(jsonPath)) return { ok: false, error: `Handoff "${id}" not found.` };
    const stat = fs.lstatSync(jsonPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`Refusing to read symlinked handoff file: ${jsonPath}`);
    }

    const doc = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    return { ok: true, handoff: doc, json_path: jsonPath, markdown_path: path.join(dir, `${id}.md`) };
  }

  list(params = {}) {
    const dir = this.getDir(params.cwd);
    if (!fs.existsSync(dir)) return { ok: true, dir, items: [] };

    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    const docs = [];
    for (const file of files) {
      const full = path.join(dir, file);
      try {
        const stat = fs.lstatSync(full);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        docs.push(JSON.parse(fs.readFileSync(full, 'utf8')));
      } catch {
        // skip malformed files
      }
    }
    docs.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    const limit = Math.max(1, Math.min(Number(params.limit) || 20, 100));
    return { ok: true, dir, items: docs.slice(0, limit) };
  }
}
