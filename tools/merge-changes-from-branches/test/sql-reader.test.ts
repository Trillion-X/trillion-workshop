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
const reader = script('reader.mjs', `let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{for(const line of s.split('\\n').filter(Boolean)){` +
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
