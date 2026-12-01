import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readFirstJsonlLine, readJsonlTail, writeJsonAtomic } from '../server/file-utils.mjs';

test('file-utils: tail reader handles multi-byte Chinese UTF-8 across chunk boundaries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-bridge-file-'));
  const file = path.join(dir, 'big.jsonl');

  const lines = [];
  for (let i = 0; i < 60; i++) {
    lines.push(JSON.stringify({ idx: i, text: `第${i}条中文消息测试_${'甲乙丙丁'.repeat(20)}` }));
  }
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');

  const first = readFirstJsonlLine(file);
  assert.equal(first.idx, 0);

  // Force tiny 512-byte chunks to guarantee splitting inside multi-byte UTF-8 lines
  const tail = readJsonlTail(file, { maxLines: 5, chunkBytes: 512, maxTotalBytes: 2048 });
  assert.equal(tail.lines.length, 5);
  assert.equal(tail.truncated, true);
  const parsed = tail.lines.map((l) => JSON.parse(l));
  assert.deepEqual(
    parsed.map((p) => p.idx),
    [55, 56, 57, 58, 59],
  );
  assert.ok(parsed[4].text.startsWith('第59条中文消息测试_'));

  const outJson = path.join(dir, 'atomic.json');
  writeJsonAtomic(outJson, { ok: true, msg: '你好' });
  assert.equal(JSON.parse(fs.readFileSync(outJson, 'utf8')).msg, '你好');

  fs.rmSync(dir, { recursive: true, force: true });
});
