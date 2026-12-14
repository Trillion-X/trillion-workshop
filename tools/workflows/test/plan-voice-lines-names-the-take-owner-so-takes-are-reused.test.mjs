// tools/workflows/test/plan-voice-lines-names-the-take-owner-so-takes-are-reused.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changeAtPath, correction } from '../do-work/correct-checks-read-bindings.mjs';

// The step as it stood asked the say workflow for takes with no owner pursuit, so no take was keyed by its words, voice and model and
// every clone line was said again whenever a run was walked again (Dec 14 2026). The corrected step names the owner pursuit from the
// owner database's own map, so an unchanged line, voice and model reuse the kept take.
const today = JSON.parse(readFileSync(new URL('./fixtures/edit-plan-voice-lines-step-2026-12-14c.json', import.meta.url), 'utf8'));
const rule = correction('plan-voice-lines-names-the-take-owner-so-takes-are-reused');
const corrected = () => {
  const step = { id: 'edit#plan-voice-lines', config: { name: today.name, input: { argv: structuredClone(today.argv) } } };
  rule.steps[0].changes.forEach(change => changeAtPath(step, change));
  return step.config;
};
const LINE1 = 'I deliberately try to time my forehand.';
const kept = [{ id: 2078, pages: LINE1 }];
function place(pursuits) {
  const root = mkdtempSync(join(tmpdir(), 'take-owner-'));
  for (const folder of ['tools/workflows/do-work', 'tools/run-sql-in-my-database/do-work', 'tools/content-identity/read-data'])
    mkdirSync(join(root, folder), { recursive: true });
  copyFileSync(new URL('../do-work/edit-narration-lines.mjs', import.meta.url), join(root, 'tools/workflows/do-work/edit-narration-lines.mjs'));
  symlinkSync(fileURLToPath(new URL('../../../node_modules', import.meta.url)), join(root, 'node_modules'));
  for (const file of ['identity.mjs', 'blake3.mjs'])
    copyFileSync(new URL(`../../content-identity/read-data/${file}`, import.meta.url), join(root, 'tools/content-identity/read-data', file));
  writeFileSync(join(root, 'tools/run-sql-in-my-database/do-work/sql-reader.mjs'), `
    const kept = ${JSON.stringify(kept)};
    const pursuits = ${JSON.stringify(pursuits)};
    const squash = text => String(text).replace(/\\s+/g, ' ').trim();
    export const sqlReader = () => ['fake'];
    export const keptReader = () => async ({ sql, params }) => {
      if (sql.includes('where_each_kind_lives')) return { exit_code: 0, result: { rows: pursuits.map(pursuit => ({ pursuit })) } };
      if (sql.includes("words->>'pages'")) return { exit_code: 0, result: { rows: kept.filter(row => squash(row.pages) === params[0]) } };
      return { exit_code: 0, result: { rows: [] } };
    };`);
  return root;
}
const card = (window = 'a') => [
  { line: 'b1', verdict: 'missing', say: LINE1, window },
  { line: 'b2', verdict: 'usable', say: 'Use the recording.', window },
];
const input = (extra = {}) => ({ card: card(), database: 'owner_for_who_runs_it', kept_in: { database: 'recipe_owner' }, work_place: '/project',
  script_identity: null, store: { credential_name: 'a-connection' }, uses_store: { credential_name: 'b-connection' }, ...extra });
const run = (config, root, body) => spawnSync(config.name, config.input.argv, { input: JSON.stringify(body), encoding: 'utf8',
  env: { ...process.env, WF_WORKSHOP_PLACE: root, WF_RUN: '/runs/1797000000-1-workflow_a-content-run' } });
const last = done => JSON.parse(done.stdout.trim().split('\n').pop());
const asStands = { name: today.name, input: { argv: today.argv } };

test('the step as it stands gives the say workflow no owner, so no take is keyed or reused', () => {
  const done = run(asStands, place(['a-pursuit']), input());
  assert.equal(done.status, 0, done.stderr);
  assert.equal(last(done).request.take_owner, undefined);
});

test('the corrected step names the one pursuit that keeps voice lines in the owner database', () => {
  const done = run(corrected(), place(['a-pursuit']), input());
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(last(done).request.take_owner, { database: 'owner_for_who_runs_it', pursuit: 'a-pursuit' });
});

test('an owner the run gives is kept, and two pursuits are never guessed between', () => {
  assert.equal(last(run(corrected(), place(['a-pursuit']), input({ owner: 'given' }))).request.take_owner.pursuit, 'given');
  assert.equal(last(run(corrected(), place(['a-pursuit', 'other']), input())).request.take_owner, undefined);
});

test('a changed b-roll window leaves each clone line request the same, so its take is reused', () => {
  const before = last(run(corrected(), place(['a-pursuit']), input()));
  const after = last(run(corrected(), place(['a-pursuit']), input({ card: card('b') })));
  assert.deepEqual(after.request, before.request);
});
