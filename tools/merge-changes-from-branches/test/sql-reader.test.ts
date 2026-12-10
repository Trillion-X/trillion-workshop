// The run where the code is: when this computer's run-sql settings name a local_reader, the SQL goes to it one request per line
// (sql_here.py --lines) and no engine command is run for it; every other tool still goes through TOOL_CALL_COMMAND; a refusing
// reader's words reach the caller. No settings file keeps the engine road; a file naming no local_reader is refused by name; the
// old SQL_READER_COMMAND variable names nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { engineIo, localReader } from '../do-work/merge.ts';

const folder = mkdtempSync(join(tmpdir(), 'merge-sql-reader-'));
const script = (name: string, body: string) => { const file = join(folder, name); writeFileSync(file, body); return file; };
const reader = script('reader.mjs', `let buffered='';process.stdin.on('data',c=>{buffered+=c;let end;while((end=buffered.indexOf('\\n'))>=0){const line=buffered.slice(0,end);buffered=buffered.slice(end+1);if(!line.trim())continue;` +
  `const r=JSON.parse(line);if(r.sql==='bad'){process.stdout.write(JSON.stringify({error:'syntax error at bad',exit:1})+'\\n');continue}` +
  `process.stdout.write(JSON.stringify({result:{columns:['seen'],rows:[{seen:r.sql}],row_count:1}})+'\\n')}})`);
const marks = join(folder, 'tool-calls');
const tool = script('tool.cjs', `require('node:fs').appendFileSync(${JSON.stringify(marks)}, process.argv[2]+'\\n');` +
  `process.stdout.write(JSON.stringify({result:{tool:process.argv[2]}}))`);
const home = (name: string, kept?: unknown) => {
  const at = join(folder, name);
  mkdirSync(join(at, '.config', 'run-sql-in-my-database'), { recursive: true });
  if (kept !== undefined) writeFileSync(join(at, '.config', 'run-sql-in-my-database', 'settings.json'), JSON.stringify(kept));
  return at;
};
process.env.TOOL_CALL_COMMAND = JSON.stringify([process.execPath, tool]);

test('SQL goes to the local reader one request per line; other tools to the tool command', async () => {
  const io = engineIo(home('with', { held_value_reader: ['x'], local_reader: [process.execPath, reader] }));
  assert.deepEqual(await io.sql({ database: 'x', sql: 'select 1' } as never), { columns: ['seen'], rows: [{ seen: 'select 1' }], row_count: 1 });
  assert.equal(existsSync(marks), false);
  assert.deepEqual(await io.callTool('tool:other', {} as never), { tool: 'tool:other' });
  assert.equal(readFileSync(marks, 'utf8'), 'tool:other\n');
  await assert.rejects(io.sql({ database: 'x', sql: 'bad' } as never), /syntax error at bad/);
});

test('no settings file is the engine road; a file naming no local_reader is refused by name; the old variable names nothing', async () => {
  const none = join(folder, 'none');
  assert.equal(localReader(none), null);
  process.env.SQL_READER_COMMAND = JSON.stringify([process.execPath, reader]);
  try {
    const io = engineIo(none);
    assert.deepEqual(await io.sql({ database: 'x', sql: 'select 1' } as never), { tool: 'tool:run-sql-in-my-database' });
  } finally { delete process.env.SQL_READER_COMMAND; }
  assert.throws(() => engineIo(home('without', { held_value_reader: ['x'] })), /name no local_reader/);
  assert.throws(() => engineIo(home('not-a-list', { local_reader: 'sql_here.py' })), /name no local_reader/);
});

// Measured Dec 9 2026: a merge asked its reads one process at a time, each paying the program's start, the vault read and a new
// connection (2.5 to 7 s a read). The readers are kept for the run, and the reads a merge asks together are answered together.
const slow = script('slow-reader.mjs', `let buffered='';process.stdin.on('data',c=>{buffered+=c;let end;while((end=buffered.indexOf('\\n'))>=0){const line=buffered.slice(0,end);buffered=buffered.slice(end+1);if(!line.trim())continue;` +
  `setTimeout(()=>process.stdout.write(JSON.stringify({result:{columns:['pid'],rows:[{pid:process.pid}],row_count:1}})+'\\n'),250)}})`);
type Seen = { pid: number };
const seenOf = (answers: unknown[]) => answers.map(answer => (answer as { rows: Seen[] }).rows[0]);

test('requests asked one at a time stay on one kept reader; requests asked together are answered at the same time by up to reader_pool readers', async () => {
  const io = engineIo(home('pooled', { held_value_reader: ['x'], local_reader: [process.execPath, slow] }));
  const alone = seenOf([await io.sql({ database: 'x', sql: 'a' } as never), await io.sql({ database: 'x', sql: 'b' } as never), await io.sql({ database: 'x', sql: 'c' } as never)]);
  assert.equal(new Set(alone.map(one => one.pid)).size, 1, 'one reader served the requests asked one after another');
  const together = seenOf(await Promise.all([1, 2, 3].map(n => io.sql({ database: 'x', sql: `q${n}` } as never))));
  assert.ok(new Set(together.map(one => one.pid)).size >= 2, `the requests asked together went to more than one reader, so each was answered while the others were: ${together.map(one => one.pid)}`);
  io.warm!('x');
});

// The cache folder and budget are this computer's setting (identity_cache in the run-sql settings, rendered from the scratch-roots
// caches row): the tool takes them from there, so no caller passes them and none can forget them.
test('engineIo opens the identity cache this computer\'s settings name, and keeps none when they name none', () => {
  const dir = join(folder, 'identity-cache');
  const io = engineIo(home('with-cache', { local_reader: [process.execPath, reader], identity_cache: { dir, budget_mb: 5 } }));
  assert.equal(io.cache!.get('version-x-1f:aa'), null);
  io.cache!.put('version-x-1f:aa', Buffer.from('row'));
  assert.equal(Buffer.from(io.cache!.get('version-x-1f:aa')!).toString('utf8'), 'row');
  assert.ok(existsSync(dir));
  const none = engineIo(home('no-cache', { local_reader: [process.execPath, reader] }));
  none.cache!.put('version-x-1f:aa', Buffer.from('row'));
  assert.equal(none.cache!.get('version-x-1f:aa'), null);
});
