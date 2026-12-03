// Each tool and path refused after the boundary changed is answered once, with its runs and times; what was refused
// before (known, or read back) is not; the path is the first absolute path the line names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newRefusals, pathOf, refusalsOf } from '../do-work/find-refused.mjs';

const run = (id, at, tool, stderr) => ({ id, changed_ms: at, body: JSON.stringify({ report: {
  cwd: `/state/tool-runs/${id}/opt/${tool}`, stderr_b64: Buffer.from(stderr).toString('base64') } }) });
const rows = [
  run('a', 100, 'old-tool', "PermissionError: [Errno 1] Operation not permitted: '/bin/ps'"),
  run('b', 300, 'old-tool', "PermissionError: [Errno 1] Operation not permitted: '/bin/ps'"),
  run('c', 310, 'writer', 'touch: /opt/app/.cache/x: Operation not permitted'),
  run('d', 320, 'writer', 'touch: /opt/app/.cache/x: Operation not permitted'),
  run('e', 330, 'node-tool', "Error: EPERM: operation not permitted, open '/srv/data/y.json'"),
  run('f', 340, 'quiet', 'all fine'),
];
const read = (from, to) => rows.filter(row => row.changed_ms >= from && row.changed_ms < to);

test('the path is the first absolute path a refused line names', () => {
  assert.equal(pathOf("Operation not permitted: '/bin/ps'"), '/bin/ps');
  assert.equal(pathOf('mkdir: /a/b: Operation not permitted'), '/a/b');
  assert.equal(pathOf('listen EPERM 127.0.0.1'), 'listen EPERM 127.0.0.1');
});

test('only a tool and path first refused after since_ms is new, once, with its runs', () => {
  const answer = newRefusals(read, { since_ms: 200, baseline_days: 1 });
  assert.deepEqual(answer.refused.map(({ tool, path, runs, first_ms, last_ms }) => ({ tool, path, runs, first_ms, last_ms })), [
    { tool: 'writer', path: '/opt/app/.cache/x', runs: 2, first_ms: 310, last_ms: 320 },
    { tool: 'node-tool', path: '/srv/data/y.json', runs: 1, first_ms: 330, last_ms: 330 },
  ]);
  assert.deepEqual(answer.known, [{ tool: 'old-tool', path: '/bin/ps' }], 'the baseline read back is answered to keep');
});

test('a kept baseline is used as given and not read again', () => {
  let asked = 0;
  const counted = (from, to) => { asked += 1; return read(from, to); };
  const answer = newRefusals(counted, { since_ms: 200, known: [{ tool: 'writer', path: '/opt/app/.cache/x' }], most: 5 });
  assert.equal(asked, 1);
  assert.deepEqual(answer.refused.map(seen => seen.tool), ['old-tool', 'node-tool']);
  assert.equal(answer.known, undefined);
});

test('a record that is not JSON or says nothing refused is left out', () => {
  assert.deepEqual(refusalsOf([{ id: 'x', changed_ms: 1, body: 'not json' }, rows[5]]), []);
});
