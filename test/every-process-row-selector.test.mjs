// Every row that runs a program and declares a result_selector: the selector picks from the parsed last JSON line the
// program prints (the engine's rule under every kind that runs a process, as an http row's picks from its reply), so a
// row's own sample run (verify, kind sample-run) is run here the way the container runner runs it
// (test-helpers/run-a-row.mjs) and the selected value must fit the tool's declared output shape. "$" is the line itself; "$.result" is
// right only for a program that prints { result: ... }. A missing or mismatched answer fails here, not as a failed
// run on someone's computer. A row with no sample that runs is named with why, and fails the test. A sample
// seeds the records a row reads (records), answers a row that holds may_reach from recorded replies (replies, read on
// shape_read_at) and gives made-up held values (held). A row no sample here can run because its run needs a real
// computer (a screen, a camera, an attached drive) has a needs-a-machine item naming exactly what (requires); every
// other row fails until its own sample proves it, except a row on test/unproved-process-rows.json: the rows unproved on Dec 3
// 2026, which may stay unproved until their samples pass, and must then come off it (the list can only shrink). Run by the push gate once for each tool folder, with that
// folder in WORKSHOP_UNIT_FOLDER, it proves that folder's rows; run with none, it proves every row. Nothing here names
// a tool.
import test from 'node:test';
import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { availableParallelism, loadavg } from 'node:os';
import Ajv from 'ajv';
import { rows as readRows } from '../test-helpers/tool-rows.mjs';
import { runRow, select } from '../test-helpers/run-a-row.mjs';
import { staleReplies } from '../test-helpers/stand-in-egress.mjs';
import { readFileSync } from 'node:fs';

const unit = process.env.WORKSHOP_UNIT_FOLDER ? basename(process.env.WORKSHOP_UNIT_FOLDER) : null;
// A row that prints its answer as JSON (invoke.stdout "json") or requires a result in its output_schema must name where its
// answer is: a row with no result_selector is read at "$", so a program that prints { result } under a schema that
// requires `result` (or the reverse) is refused by the engine as answer-shape-mismatch on someone's computer.
export const namesItsAnswer = row => Array.isArray(row.invoke?.run)
  && (typeof row.result_selector === 'string' || row.invoke.stdout === 'json' || (row.output_schema?.required ?? []).includes('result'));
const processRows = readRows().filter(({ folder }) => unit === null || folder === unit).map(({ payload }) => payload)
  .filter(namesItsAnswer);
const unnamedAnswers = processRows.filter(row => typeof row.result_selector !== 'string').map(row => row.id).sort();
// The rows unproved when the list was made (Dec 3 2026), with why: the only rows that may stay unproved. It only shrinks.
export const unprovedAllowed = JSON.parse(readFileSync(new URL('./unproved-process-rows.json', import.meta.url), 'utf8')).rows;

/** Of the rows found unproved (`unproved`: `id: why` lines) and the rows accounted for (`accounted`: id -> how), what the list
 *  does not allow: an unproved row not on it, and a listed row that is now proved, needs a machine or is no longer a row here. */
export function againstTheList(unprovedLines, accounted, allowed = unprovedAllowed, inScope = () => true) {
  const unprovedIds = new Set(unprovedLines.map(line => line.slice(0, line.indexOf(': '))));
  const fresh = unprovedLines.filter(line => !(line.slice(0, line.indexOf(': ')) in allowed));
  const stale = Object.keys(allowed).filter(id => inScope(id) && !unprovedIds.has(id))
    .map(id => `${id}: ${accounted.has(id) ? `it is ${accounted.get(id)} now; take it off test/unproved-process-rows.json` : 'it is no longer a process row; take it off test/unproved-process-rows.json'}`);
  return { fresh, stale };
}

const samplesOf = row => [row.verify ?? []].flat().filter(check => check?.kind === 'sample-run' && 'input' in check);
// A row whose run truly needs a real computer (a screen, a camera, an attached drive) says so in its verify list:
// { kind: "needs-a-machine", requires: "<OS, permission, device>", proved_on: null | "<date it was proved there>" }.
// Only an item with a non-empty `requires` accounts for a row; any other is named as wrong.
const machineItemsOf = row => [row.verify ?? []].flat().filter(check => check?.kind === 'needs-a-machine');
const machineItemWrong = item => (typeof item.requires !== 'string' || !item.requires.trim() ? 'its needs-a-machine item has no requires'
  : !('proved_on' in item) || (item.proved_on !== null && (typeof item.proved_on !== 'string' || !item.proved_on.trim())) ? 'its needs-a-machine item has no proved_on (null, or the date it was proved)'
  : null);

// How a row is accounted for: { proved } by a passing sample of its own, else { machine: <requires> } by well-formed
// needs-a-machine items, else { unproved: <why> }.
export function accountFor(row, proved, why = new Map()) {
  if (proved.has(row.id)) return { proved: true };
  const items = machineItemsOf(row);
  const bad = items.map(machineItemWrong).find(Boolean);
  if (items.length && !bad) return { machine: items.map(item => item.requires).join('; ') };
  return { unproved: bad ?? (samplesOf(row).length ? why.get(row.id) : 'it has no sample run; add one to its verify list') };
}

// Samples run at once: at least eight (as before), and more when the cores not busy now allow it. A sample is a whole program
// run; with fewer cores free than that, the 60 s per-sample cap is what the load is measured against.
const samplesAtOnce = () => Math.max(8, availableParallelism() - Math.ceil(loadavg()[0]));

// Every sample of every row, run samplesAtOnce() at a time: { row, sample, ran } per sample.
async function runAll(limit = samplesAtOnce()) {
  const work = processRows.flatMap(row => samplesOf(row).map(sample => ({ row, sample })));
  const done = [];
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < work.length) {
      const { row, sample } = work[next++];
      let ran;
      try {
        const stale = staleReplies(sample);
        ran = stale ? { cannot: stale } : await runRow(row, sample.input, sample);
      } catch (error) {
        ran = { cannot: error.message };
      }
      done.push({ row, sample, ran });
    }
  }));
  return done;
}

const shown = value => { const text = JSON.stringify(value) ?? String(value); return text.length > 160 ? `${text.slice(0, 160)}…` : text; };

// The engine's answer scanner recognizes these JSON Schema keywords. Ignore presentation and workflow-submit constraints
// here, and treat oneOf as a choice of any matching branch, as the engine does.
const shapeKeywords = ['type', 'required', 'enum', 'const'];
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function toolShape(schema) {
  if (!isObject(schema)) return {};
  const shape = {};
  for (const key of shapeKeywords) {
    const value = schema[key];
    if (value !== undefined && !(Array.isArray(value) && value.length === 0 && (key === 'type' || key === 'required'))) shape[key] = value;
  }
  if (isObject(schema.properties)) {
    shape.properties = Object.fromEntries(Object.entries(schema.properties).map(([name, child]) => [name, toolShape(child)]));
  }
  if (isObject(schema.items)) shape.items = toolShape(schema.items);
  const choices = [schema.anyOf, schema.oneOf].filter(list => Array.isArray(list) && list.length);
  if (choices.length) shape.allOf = choices.map(list => ({ anyOf: list.map(toolShape) }));
  return shape;
}

const ajv = new Ajv({ strict: false, validateSchema: false });
const checkers = new WeakMap();
function selectedAnswerProblem(row, last) {
  const value = select(last, row.result_selector);
  if (value === undefined) return `result_selector ${row.result_selector} finds nothing in the last line ${shown(last)}`;
  if (!checkers.has(row)) checkers.set(row, ajv.compile(toolShape(row.output_schema)));
  const check = checkers.get(row);
  if (!check(value)) {
    const error = check.errors[0];
    return `result_selector ${row.result_selector} picks an answer that leaves output_schema at $${error.instancePath}: ${error.message}`;
  }
  return null;
}

test('every process row that prints JSON or requires a result names its result_selector', () => {
  assert.deepEqual(unnamedAnswers, [], `a process row with stdout json or a required result that names no result_selector (name where the program's answer is, "$" or "$.result"):\n${unnamedAnswers.join('\n')}`);
});

test('a selected answer is checked against the declared shape after selection', () => {
  const output_schema = {
    type: 'object', required: ['op'], properties: { op: { oneOf: [{ const: 'settle' }, { type: 'string' }], minLength: 20 } },
  };
  const raw = { result: { op: 'settle' } };
  assert.match(selectedAnswerProblem({ result_selector: '$', output_schema }, raw), /required property 'op'/);
  assert.equal(selectedAnswerProblem({ result_selector: '$.result', output_schema }, raw), null);
  assert.equal(selectedAnswerProblem({ result_selector: '$', output_schema }, raw.result), null);
  assert.match(selectedAnswerProblem({ result_selector: '$.result', output_schema }, raw.result), /finds nothing/);
  assert.match(selectedAnswerProblem({ result_selector: '$.result', output_schema }, { result: { op: 1 } }), /output_schema/);
});

test('every process row\'s result_selector picks the declared shape from the last line its own sample prints', { timeout: 600_000 }, async t => {
  const runs = await runAll();
  const wrong = [];
  const proved = new Set();
  const mismatched = new Set();
  const why = new Map();
  for (const { row, ran } of runs) {
    if (ran.cannot) { why.set(row.id, `its sample cannot run here: ${ran.cannot}`); continue; }
    if (ran.unanswered.length) { why.set(row.id, `its sample asked for a reply it has not recorded: ${ran.unanswered.join(', ')}`); continue; }
    if (ran.code !== 0) {
      // A run that exits non-zero answers its error; the engine picks nothing from it, so it proves no selector.
      const said = ran.last?.error ?? ran.stderr.trim().split('\n').at(-1) ?? '';
      why.set(row.id, `its sample exits ${ran.code}: ${shown(said)}`);
      continue;
    }
    const problem = selectedAnswerProblem(row, ran.last);
    if (problem) {
      wrong.push(`${row.id}: ${problem}`);
      mismatched.add(row.id);
    } else proved.add(row.id);
  }
  const machine = [];
  const unproved = [];
  const how = new Map();
  for (const row of processRows) {
    if (mismatched.has(row.id)) {
      proved.delete(row.id);
      how.set(row.id, 'mismatched');
      continue;
    }
    const accounted = accountFor(row, proved, why);
    if (accounted.machine) { machine.push(`${row.id}: needs a machine: ${accounted.machine}`); how.set(row.id, 'needs-a-machine'); }
    else if (accounted.unproved) unproved.push(`${row.id}: ${accounted.unproved}`);
    else how.set(row.id, 'proved by its own sample');
  }
  machine.sort(); unproved.sort();
  t.diagnostic(`${processRows.length} process rows${unit ? ` in tools/${unit}` : ''}: ${proved.size} proved by their own sample, `
    + `${mismatched.size} mismatch the answer shape, ${machine.length} need a machine, ${unproved.length} neither`);
  for (const line of machine) t.diagnostic(`  ${line}`);
  for (const line of unproved) t.diagnostic(`  ${line}`);
  wrong.sort();
  assert.deepEqual(wrong, [], `a program answer that does not fit its selector and output shape:\n${wrong.join('\n')}`);
  // With a folder filter, only that folder's listed rows are judged for having come off.
  const inUnit = new Set(processRows.map(row => row.id));
  const { fresh, stale } = againstTheList(unproved, how, unprovedAllowed, id => unit === null || inUnit.has(id));
  assert.deepEqual(fresh, [], `a process row with neither a passing sample run nor a needs-a-machine item with its requires, and not on test/unproved-process-rows.json (which only shrinks):\n${fresh.join('\n')}`);
  assert.deepEqual(stale, [], `a row on test/unproved-process-rows.json that is proved now or gone, to take off the list:\n${stale.join('\n')}`);
});

test('a process row with neither a passing sample nor a needs-a-machine item that names its requires is not accounted for', () => {
  const row = verify => ({ id: 'tool:made-up', invoke: { run: ['node'] }, result_selector: '$', verify });
  const none = new Set();
  assert.deepEqual(accountFor(row([]), new Set(['tool:made-up'])), { proved: true });
  assert.match(accountFor(row([]), none).unproved, /no sample run/);
  assert.match(accountFor(row([{ kind: 'sample-run', input: {} }]), none, new Map([['tool:made-up', 'its sample exits 1']])).unproved, /exits 1/);
  assert.match(accountFor(row([{ kind: 'needs-a-machine', requires: '', proved_on: null }]), none).unproved, /no requires/);
  assert.match(accountFor(row([{ kind: 'needs-a-machine', requires: '   ', proved_on: null }]), none).unproved, /no requires/);
  assert.match(accountFor(row([{ kind: 'needs-a-machine', proved_on: null }]), none).unproved, /no requires/);
  assert.match(accountFor(row([{ kind: 'needs-a-machine', requires: 'macOS with a display' }]), none).unproved, /no proved_on/);
  assert.deepEqual(accountFor(row([{ kind: 'needs-a-machine', requires: 'macOS with a display', proved_on: null }]), none),
    { machine: 'macOS with a display' });
});

test('the unproved list only shrinks: a new unproved row fails, and a listed row that is proved or gone must come off', () => {
  const allowed = { 'tool:old-a': 'no sample', 'tool:old-b': 'no sample', 'tool:old-c': 'no sample' };
  const how = new Map([['tool:old-b', 'proved by its own sample']]);
  const { fresh, stale } = againstTheList(['tool:old-a: it has no sample run', 'tool:new: it has no sample run'], how, allowed);
  assert.deepEqual(fresh, ['tool:new: it has no sample run']);
  assert.deepEqual(stale, [
    'tool:old-b: it is proved by its own sample now; take it off test/unproved-process-rows.json',
    'tool:old-c: it is no longer a process row; take it off test/unproved-process-rows.json',
  ]);
  assert.deepEqual(againstTheList(['tool:old-a: x'], new Map(), allowed, id => id === 'tool:old-a'), { fresh: [], stale: [] }, 'a folder run judges only its own listed rows');
  assert.ok(Object.keys(unprovedAllowed).length > 0 && Object.keys(unprovedAllowed).every(id => id.startsWith('tool:')));
});

test('the app-tool descriptor selects the direct answer from its synthetic stdio consumer', async () => {
  const row = readRows().find(({ payload }) => payload?.id === 'tool:use-an-app-on-this-computer')?.payload;
  assert.ok(row, 'the app tool descriptor is present');
  assert.equal(row.result_selector, '$');
  const sample = samplesOf(row).find(check => check.input.app === 'fixture');
  assert.ok(sample, 'the descriptor declares its synthetic sample for every catalogue consumer');
  const ran = await runRow(row, sample.input, sample);
  assert.equal(ran.code, 0, ran.stderr || JSON.stringify(ran));
  assert.deepEqual(ran.last, {
    app: 'fixture', label: 'Fixture', operation: 'echo', ok: true,
    answer: { seen: { proof: 'descriptor-consumer' } }, said: 'Fixture did echo.',
  });
  assert.deepEqual(select(ran.last, row.result_selector), ran.last);
  assert.equal(select(ran.last, '$.result'), undefined, 'the app tool prints its value directly, not inside { result }');
});
