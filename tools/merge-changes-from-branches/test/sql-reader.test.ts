// The run where the code is: with SQL_READER_COMMAND the SQL goes to the caller's local reader and no engine command is run
// for it; every other tool still goes through TOOL_CALL_COMMAND; a refusing reader's words reach the caller.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { engineIo } from '../do-work/merge.ts';

const folder = mkdtempSync(join(tmpdir(), 'merge-sql-reader-'));
const script = (name: string, body: string) => { const file = join(folder, name); writeFileSync(file, body); return file; };
const reader = script('reader.mjs', `let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{const r=JSON.parse(s);` +
  `if(r.sql==='bad'){process.stdout.write(JSON.stringify({error:'syntax error at bad'}));process.exit(1)}` +
  `process.stdout.write(JSON.stringify({result:{columns:['seen'],rows:[{seen:r.sql}],row_count:1}}))})`);
const marks = join(folder, 'tool-calls');
const tool = script('tool.cjs', `require('node:fs').appendFileSync(${JSON.stringify(marks)}, process.argv[2]+'\\n');` +
  `process.stdout.write(JSON.stringify({result:{tool:process.argv[2]}}))`);

test('SQL goes to the local reader; other tools to the tool command', async () => {
  process.env.TOOL_CALL_COMMAND = JSON.stringify([process.execPath, tool]);
  process.env.SQL_READER_COMMAND = JSON.stringify([process.execPath, reader]);
  const io = engineIo();
  assert.deepEqual(await io.sql({ database: 'x', sql: 'select 1' } as never), { columns: ['seen'], rows: [{ seen: 'select 1' }], row_count: 1 });
  assert.equal(existsSync(marks), false);
  assert.deepEqual(await io.callTool('tool:other', {} as never), { tool: 'tool:other' });
  assert.equal(readFileSync(marks, 'utf8'), 'tool:other\n');
  await assert.rejects(io.sql({ database: 'x', sql: 'bad' } as never), /syntax error at bad/);
});

test('a reader that is not a list of words is refused', () => {
  process.env.TOOL_CALL_COMMAND = JSON.stringify([process.execPath, tool]);
  process.env.SQL_READER_COMMAND = '"held_database.py"';
  assert.throws(() => engineIo(), /SQL_READER_COMMAND is the local SQL reader/);
  delete process.env.SQL_READER_COMMAND;
});
