// A file a tool makes carries its made-from record with no declaration by any actor; Node and Python write one format.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { madeFromOf, readMadeFrom, recordMadeFrom } from '../read-data/made-from.mjs';
import { makeHashCodeHexFromBytes } from '../read-data/identity.mjs';

const READ_DATA = fileURLToPath(new URL('../read-data', import.meta.url));
const RUN = { WF_RUN: '1796865044-84914933443000-workflow_make-one-piece-edit', WF_ACTOR: 'whoever answers the step' };

// A temp folder this test removes when it ends. The tool's tests reach nothing outside the tool but the Workshop's own
// tools/workflows (tool:add-a-tool-to-a-project copies content-identity with its tests and names only those as left out).
const tempFolder = t => {
  const dir = mkdtempSync(join(tmpdir(), 'made-from-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('a record beside a file that was replaced proves nothing', t => {
  const dir = tempFolder(t);
  const out = join(dir, 'mark.png');
  writeFileSync(out, 'a cross');
  recordMadeFrom(out, { tool: 'tool:draw', recipe: '1f:' + 'a'.repeat(64) });
  assert.ok(readMadeFrom(out));
  writeFileSync(out, 'a check');
  assert.equal(readMadeFrom(out), null, 'same size, other bytes');
  writeFileSync(out, 'a longer check');
  assert.equal(readMadeFrom(out), null, 'other size');
});

test('a record that names no tool, no recipe or an input without its identity is refused when written and not read', t => {
  const dir = tempFolder(t);
  const out = join(dir, 'clip.mp4');
  writeFileSync(out, 'clip');
  assert.throws(() => recordMadeFrom(out, { recipe: 'r' }), /names the tool/);
  assert.throws(() => recordMadeFrom(out, { tool: 'tool:x' }), /names the recipe/);
  assert.throws(() => recordMadeFrom(out, { tool: 'tool:x', recipe: 'r', inputs: [{ identity: 'sha256:x' }] }), /needs its identity/);
  writeFileSync(madeFromOf(out), JSON.stringify({ recipe: 'r', inputs: [], bytes: 4, output: makeHashCodeHexFromBytes(Buffer.from('clip')) }));
  assert.equal(readMadeFrom(out), null, 'no tool');
});

test('the Python writer and the Node writer write one format', t => {
  const dir = tempFolder(t);
  const input = join(dir, 'font.ttc'), node = join(dir, 'node.png'), python = join(dir, 'python.png');
  writeFileSync(input, 'glyphs');
  writeFileSync(node, 'drawn');
  writeFileSync(python, 'drawn');
  const recipe = '1f:' + 'b'.repeat(64);
  const fromNode = recordMadeFrom(node, { tool: 'tool:draw', recipe, inputs: [input] }, RUN);
  execFileSync('python3', ['-I', '-c', 'import sys, json; sys.path.insert(0, sys.argv[1]); from made_from import record_made_from; '
    + 'record_made_from(sys.argv[2], tool="tool:draw", recipe=sys.argv[3], inputs=[sys.argv[4]], environment=json.loads(sys.argv[5]))',
  READ_DATA, python, recipe, input, JSON.stringify(RUN)]);
  const fromPython = JSON.parse(readFileSync(madeFromOf(python), 'utf8'));
  assert.deepEqual(fromPython, fromNode);
  assert.deepEqual(readMadeFrom(python), fromNode, 'each reads what the other wrote');
});
