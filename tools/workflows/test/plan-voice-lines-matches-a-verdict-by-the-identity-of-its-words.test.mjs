// tools/workflows/test/plan-voice-lines-matches-a-verdict-by-the-identity-of-its-words.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changeAtPath, correction } from '../do-work/correct-checks-read-bindings.mjs';

// The step as the first correction left it found a clone line's verdict by the label "run RUN line BEAT". The verdicts of the Dec 4
// arm-start and Part 3 shorts were kept under other labels (a film step, no run), so their lines found none (Dec 14 2026). The
// corrected step takes the passed verdict that holds the exact words, by the BLAKE3 identity of the normalized words.
const today = JSON.parse(readFileSync(new URL('./fixtures/edit-plan-voice-lines-step-2026-12-14b.json', import.meta.url), 'utf8'));
const rule = correction('plan-voice-lines-matches-a-verdict-by-the-identity-of-its-words');
const corrected = () => {
  const step = { id: 'edit#plan-voice-lines', config: { name: today.name, input: { argv: structuredClone(today.argv) } } };
  rule.steps[0].changes.forEach(change => changeAtPath(step, change));
  return step.config;
};

const LINE1 = 'I deliberately try to time my forehand.';
const LINE2 = 'If your forehand already runs on, this is not for you.';
// A Workshop place with the real narration script, the real identity module and a reader that answers voice_verdicts from `kept`:
// [{id, pages, label}] (every row passed), and answers the label query only from rows whose label matches.
function place(kept) {
  const root = mkdtempSync(join(tmpdir(), 'voice-words-'));
  for (const folder of ['tools/workflows/do-work', 'tools/run-sql-in-my-database/do-work', 'tools/content-identity/read-data'])
    mkdirSync(join(root, folder), { recursive: true });
  copyFileSync(new URL('../do-work/edit-narration-lines.mjs', import.meta.url), join(root, 'tools/workflows/do-work/edit-narration-lines.mjs'));
  // the identity module imports its hash library by package name, so the place reaches the repository's installed packages
  symlinkSync(fileURLToPath(new URL('../../../node_modules', import.meta.url)), join(root, 'node_modules'));
  for (const file of ['identity.mjs', 'blake3.mjs'])
    copyFileSync(new URL(`../../content-identity/read-data/${file}`, import.meta.url), join(root, 'tools/content-identity/read-data', file));
  writeFileSync(join(root, 'tools/run-sql-in-my-database/do-work/sql-reader.mjs'), `
    const kept = ${JSON.stringify(kept)};
    const squash = text => String(text).replace(/\\s+/g, ' ').trim();
    export const sqlReader = () => ['fake'];
    export const keptReader = () => async ({ sql, params }) => {
      if (sql.includes("words->>'pages'")) return { exit_code: 0, result: { rows: kept.filter(row => squash(row.pages) === params[0]).map(({ id, pages }) => ({ id, pages })) } };
      if (sql.includes('workflow like')) return { exit_code: 0, result: { rows: kept.filter(row => row.label.startsWith('run ' + params[0].slice(4).split('%')[0])).map(({ id }) => ({ id })).slice(0, 1) } };
      return { exit_code: 0, result: { rows: [] } };
    };`);
  return root;
}
const card = [
  { line: 'b1', verdict: 'missing', say: LINE1 },
  { line: 'b2', verdict: 'missing', say: LINE2 },
  { line: 'b3', verdict: 'usable', say: 'Use the recording.' },
];
const input = (extra = {}) => ({ card, database: 'owner_for_who_runs_it', kept_in: { database: 'recipe_owner' }, work_place: '/project',
  script_identity: null, store: { credential_name: 'a-connection' }, uses_store: { credential_name: 'b-connection' }, ...extra });
const run = (config, root, body) => spawnSync(config.name, config.input.argv, { input: JSON.stringify(body), encoding: 'utf8',
  env: { ...process.env, WF_WORKSHOP_PLACE: root, WF_RUN: '/runs/1797000000-1-workflow_a-content-run' } });
const last = done => JSON.parse(done.stdout.trim().split('\n').pop());
// verdicts kept by a film step, with no run in their label
const otherLabel = [{ id: 2078, pages: LINE1, label: 'workflow:a-content-workflow film#answer/film line 1' },
  { id: 2090, pages: LINE2, label: 'workflow:a-content-workflow film#answer/film line 2' }];

test("the step as it stands finds no verdict kept under another label", () => {
  const done = run({ name: today.name, input: { argv: today.argv } }, place(otherLabel), input());
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /kept no passed voice verdict/);
});

test('each clone line takes the passed verdict that holds its exact words, whatever run kept it', () => {
  const done = run(corrected(), place(otherLabel), input());
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(last(done).request.lines.map(({ line, verdict_id }) => [line, verdict_id]), [[1, 2078], [2, 2090]]);
});

test('spacing differences are one set of words; a changed word is another', () => {
  const spaced = [{ id: 5, pages: '  I deliberately   try to time my forehand. ', label: 'x' }, { id: 6, pages: LINE2, label: 'x' }];
  assert.deepEqual(last(run(corrected(), place(spaced), input())).request.lines.map(l => l.verdict_id), [5, 6]);
  const changed = [{ id: 5, pages: 'I deliberately try to time my backhand.', label: 'x' }, { id: 6, pages: LINE2, label: 'x' }];
  const done = run(corrected(), place(changed), input());
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /No passed voice verdict holds the exact words of clone line b1/);
});

test('a line no verdict holds stops the step and nothing is said', () => {
  const done = run(corrected(), place([otherLabel[0]]), input());
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /exact words of clone line b2/);
});

test('a card with no line to say needs nothing, and the step keeps no home folder in it', () => {
  const none = [{ line: 'b3', verdict: 'usable', say: 'Use the recording.' }];
  assert.deepEqual(last(run(corrected(), place([]), input({ card: none }))), { lines: [], needed: false });
  assert.doesNotMatch(JSON.stringify(corrected()), /\/Users\//);
});
