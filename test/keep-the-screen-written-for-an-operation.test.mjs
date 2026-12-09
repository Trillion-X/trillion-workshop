// The two rows that keep and read the screen written for an operation (tools/ui/what-this-tool-does-and-how-to-run-it.json),
// run the way the container runs a row (test-helpers/run-a-row.mjs) over the records the sample hands in as the caller's own.
// Whoever made a screen, it is the same row: only made_by differs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runRow } from '../test-helpers/run-a-row.mjs';
import { makeHashCodeHexFromBytes } from '../tools/content-identity/read-data/identity.mjs';

const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const data = read('../tools/ui/show/run-the-screen-an-ai-wrote/kept-screens/kept-screens.json');
const byId = Object.fromEntries(read('../tools/ui/what-this-tool-does-and-how-to-run-it.json').records.map(row => [row.payload.id, row.payload]));
const keepRow = byId['tool:keep-a-screen-for-an-operation'];
const readRow = byId['tool:read-the-screen-kept-for-an-operation'];
const last = run => JSON.parse(run.stdout.trim().split('\n').at(-1));
const operation = 'tools:run tool:example';
const code = '<main id="a">Example</main><script>door.size()</script>';
const identityOf = text => makeHashCodeHexFromBytes(new TextEncoder().encode(text));

test('both rows exist and name the one kind of record', () => {
  assert.ok(keepRow && readRow);
  for (const row of [keepRow, readRow]) assert.deepEqual(row.stored.map(right => [right.kind, right.prefix]), [[data.record_type, data.id_start]]);
});

test('keeping a screen answers its BLAKE3 identity and hands back one ordinary row', async () => {
  const run = await runRow(keepRow, { operation, code, made_by: 'ai:chat' }, { records: [] });
  assert.equal(run.code, 0, run.stderr);
  const { result } = last(run);
  assert.equal(result.id, identityOf(code));
  assert.match(result.id, /^1f:[0-9a-f]{64}$/);
  assert.equal(result.first_kept, true);
  assert.equal(result.keep.length, 1);
  const [row] = result.keep;
  assert.equal(row.type, data.record_type);
  assert.equal(row.id, result.record);
  assert.ok(row.id.startsWith(data.id_start) && row.id.endsWith(`:${result.id}`));
  assert.deepEqual({ ...row.value, kept_at: undefined }, { operation, code, language: 'html', made_by: 'ai:chat', identity: result.id, kept_at: undefined });
});

test('a kept screen reads back for the same operation and not for another', async () => {
  const kept = last(await runRow(keepRow, { operation, code, made_by: 'person:a-visitor' }, { records: [] })).result.keep;
  const again = last(await runRow(readRow, { operation }, { records: kept })).result;
  assert.deepEqual(again.rows.map(row => [row.id, row.code, row.made_by]), [[identityOf(code), code, 'person:a-visitor']]);
  const other = last(await runRow(readRow, { operation: 'tools:run tool:other' }, { records: kept })).result;
  assert.deepEqual(other.rows, []);
});

test('the newest screen kept for an operation is the one read, whoever made it', async () => {
  const first = last(await runRow(keepRow, { operation, code, made_by: 'ai:chat' }, { records: [] })).result.keep;
  await new Promise(done => setTimeout(done, 5));
  const second = '<p>second</p>';
  const both = [...first, ...last(await runRow(keepRow, { operation, code: second, made_by: 'person:a-visitor' }, { records: first })).result.keep];
  const newest = last(await runRow(readRow, { operation }, { records: both })).result.rows[0];
  assert.equal(newest.code, second);
  assert.equal(newest.made_by, 'person:a-visitor');
});

test('keeping the same code again makes it the newest and keeps its first maker, as one row', async () => {
  const first = last(await runRow(keepRow, { operation, code, made_by: 'ai:chat' }, { records: [] })).result.keep;
  await new Promise(done => setTimeout(done, 5));
  const again = last(await runRow(keepRow, { operation, code, made_by: 'person:a-visitor', id: identityOf(code).slice(3) }, { records: first })).result;
  assert.equal(again.first_kept, false);
  assert.equal(again.made_by, 'ai:chat');
  assert.equal(again.keep[0].id, first[0].id);
  assert.ok(again.keep[0].value.kept_at > first[0].value.kept_at);
});

test('code over the cap, empty words and a wrong id are refused with words and nothing is written', async () => {
  const refusals = [
    { operation, code: 'x'.repeat(data.most_code_bytes + 1), made_by: 'ai:chat' },
    { operation, code: 'é'.repeat(data.most_code_bytes / 2 + 1), made_by: 'ai:chat' },
    { operation, code: '   ', made_by: 'ai:chat' },
    { operation: '', code, made_by: 'ai:chat' },
    { operation: 'x'.repeat(data.most_operation_chars + 1), code, made_by: 'ai:chat' },
    { operation, code, made_by: '' },
    { operation, code, made_by: 'ai:chat', id: identityOf('something else') },
  ];
  for (const input of refusals) {
    const run = await runRow(keepRow, input, { records: [] });
    assert.equal(run.code, 1, JSON.stringify(input).slice(0, 80));
    assert.ok(last(run).error.length > 10);
    assert.equal(last(run).result, undefined);
  }
  const atCap = await runRow(keepRow, { operation, code: 'x'.repeat(data.most_code_bytes), made_by: 'ai:chat' }, { records: [] });
  assert.equal(atCap.code, 0, atCap.stderr);
});
