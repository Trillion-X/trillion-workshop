// The container card must put the request on standard input before this writer can read its held connections.
// These startup fixtures use the unchanged program with fake names and empty, instrumented held reads; no database opens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const row = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'))
  .records.map(record => record.payload).find(payload => payload.id === 'tool:keep-page-words');
const entry = fileURLToPath(new URL('../do-work/keep-page-words.mjs', import.meta.url));
const request = { store: 'fixture_rules', database: 'fixture_site', site: 'fixture.invalid',
  table: 'pages', key: { path: '/questions' }, values: { title: 'Fixture title' } };

// Record attempts to read only the two held descriptors, and give each an empty value so even a complete request stops
// at the existing missing-connection safeguard. File-backed source/data reads and standard input remain the real reads.
const heldReadProbe = 'data:text/javascript,' + encodeURIComponent(`
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  const read = fs.readFileSync;
  fs.readFileSync = (path, ...args) => {
    if (path === 3 || path === 4) {
      process.stderr.write('FIXTURE_HELD_READ_' + path + '\\n');
      return '';
    }
    return read(path, ...args);
  };
  syncBuiltinESMExports();
`);

function run(input, stdin = row.invoke.stdin) {
  if (stdin !== undefined) assert.deepEqual(stdin, { fill: { from: 'input' } });
  const result = spawnSync(process.execPath, ['--import', heldReadProbe, entry], {
    input: stdin === undefined ? '' : JSON.stringify(input), encoding: 'utf8', timeout: 5000, env: {},
  });
  assert.equal(result.error, undefined, 'the real writer must finish within the bounded fixture');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  return result.stderr;
}

test('the container delivers the full JSON input to the real writer without changing either credential mount', () => {
  assert.deepEqual(row.invoke.stdin, { fill: { from: 'input' } });
  assert.deepEqual(row.invoke.key, [
    { secret_name_from_input: 'database', held_suffix: '-connection', fd: 3, only_when: { input: 'database', present: true } },
    { secret_name_from_input: 'store', held_suffix: '-connection', fd: 4, only_when: { input: 'store', present: true } },
  ]);
  assert.deepEqual(row.invoke.may_reach, []);
  assert.equal(run(request), 'FIXTURE_HELD_READ_3\nFIXTURE_HELD_READ_4\nNo connection was handed to this run for "fixture_site". Hold the connection string under its name followed by -connection.\n');
});

test('missing standard input reproduces the original JSON failure before either held descriptor is read', () => {
  const result = spawnSync(process.execPath, ['--import', heldReadProbe, entry], {
    input: '', encoding: 'utf8', timeout: 5000, env: {},
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'Unexpected end of JSON input\n');
});

for (const field of ['store', 'database']) {
  test(`valid JSON missing ${field} is refused before either held descriptor is read`, () => {
    const { [field]: _missing, ...input } = request;
    const error = run(input);
    assert.match(error, new RegExp(`^${field} is required:`));
    assert.doesNotMatch(error, /FIXTURE_HELD_READ_/);
    assert.doesNotMatch(error, /Unexpected end of JSON input/);
  });
}
