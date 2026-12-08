// tools/page-critic/do-work/judge-database-rules.mjs: a rule's own SQL is run in each named database and its columns are the
// comparison's values; a miscalibrated rule is refused; a database without the table is not applicable, never a pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { judgeDatabaseRules } from '../do-work/judge-database-rules.mjs';

const STRAY = { id: 'stray', reads: { kind: 'postgres-row-count', sql: 'select count(*) as stray from research_files' },
  state: '{database}: {stray} copies.', says: '{database} holds {stray} copies.', fails_when: [{ op: 'gt', than: 0, value: 'stray' }],
  calibration: [{ expect: true, values: { stray: 1 } }, { expect: false, values: { stray: 0 } }] };
const OTHER_ROW = { id: 'other-row', reads: { kind: 'postgres-row-count', sql: 'select 1 as a, 2 as b' }, state: '{a}', says: '{a} {b}',
  fails_when: [{ op: 'gt', than_value: 'a', value: 'b' }], calibration: [{ expect: true, values: { a: 1, b: 2 } }, { expect: false, values: { a: 2, b: 1 } }] };
const WRONG = { ...STRAY, id: 'wrong', calibration: [{ expect: true, values: { stray: 0 } }, { expect: false, values: { stray: 1 } }] };
const PAGE_RULE = { id: 'page', reads: { kind: 'text-lines' }, fails_when: [{ op: 'gt', than: 0, value: 'words' }] };

const readRows = async (database, sql) => {
  if (database === 'none') throw Object.assign(new Error('relation "research_files" does not exist'), { missing_relation: true });
  if (database === 'broken') throw new Error('connection refused');
  if (sql.includes('select 1 as a')) return [{ a: '1', b: '2' }];
  return [{ stray: database === 'dirty' ? '2' : '0' }];
};

test('a rule row decides each database by its own SQL columns, with counts read as numbers', async () => {
  const report = await judgeDatabaseRules({ rubrics: [STRAY, OTHER_ROW], subjects: [{ kind: 'database', name: 'dirty' }, { kind: 'database', name: 'clean' }], readRows });
  assert.deepEqual(report.findings.map(finding => [finding.rubric, finding.subject]), [['stray', 'dirty'], ['other-row', 'dirty'], ['other-row', 'clean']]);
  assert.equal(report.findings[0].says, 'dirty holds 2 copies.');
  assert.equal(report.verdicts.find(verdict => verdict.subject === 'clean' && verdict.rubric === 'stray').accepted, true);
  assert.deepEqual(report.calibration.map(one => one.passed), [true, true]);
});

test('a miscalibrated rule is refused, a database without the table is not applicable, a failing database refuses that read', async () => {
  const report = await judgeDatabaseRules({ rubrics: [WRONG, STRAY, PAGE_RULE], subjects: [{ kind: 'database', name: 'none' }, { kind: 'database', name: 'broken' }], readRows });
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.verdicts, []);
  assert.deepEqual(report.refused.map(one => [one.rubric, one.subject]), [['wrong', undefined], ['stray', 'broken']]);
  assert.deepEqual(report.not_applicable.map(one => [one.rubric, one.subject]), [['stray', 'none']]);
});

// Media-file and repository rules: the reader is chosen by reads.kind, the subject's own kind decides what is read.
const PREVIEW = { id: 'preview', reads: { kind: 'media-file' }, says: '{name} is {height}p at {mbps} Mbps.',
  fails_when: [[{ op: 'in', value: 'role', than: ['review', 'preview'] }, { op: 'gt', value: 'mbps', than: 2 }]],
  calibration: [{ expect: true, values: { role: 'review', mbps: 20.3 } }, { expect: false, values: { role: 'review', mbps: 1.5 } }, { expect: false, values: { role: 'final', mbps: 43 } }] };
const CHECKOUT = { id: 'checkout', reads: { kind: 'repository' }, says: '{name}: {untracked_gb} GB untracked against {tracked_gb} GB tracked.',
  fails_when: [[{ op: 'gt', value: 'untracked_gb', than_value: 'tracked_gb' }]],
  calibration: [{ expect: true, values: { untracked_gb: 150, tracked_gb: 17 } }, { expect: false, values: { untracked_gb: 0.5, tracked_gb: 17 } }] };

const here = mkdtempSync(join(tmpdir(), 'judge-subject-'));
const ffmpegHere = spawnSync('ffmpeg', ['-version']).status === 0;
const make = (name, source, rate) => {
  const path = join(here, name);
  const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', source, '-c:v', 'libx264', ...rate, '-pix_fmt', 'yuv420p', '-y', path]);
  assert.equal(made.status, 0, String(made.stderr));
  return path;
};

test('a media file is judged by its own ffprobe values and the role its kept thing has', { skip: !ffmpegHere }, async () => {
  const heavy = make('heavy.mp4', 'nullsrc=s=320x180:r=10:d=3,geq=random(1)*255:128:128', ['-crf', '0']), light = make('light.mp4', 'testsrc=size=320x180:rate=10:duration=3', ['-b:v', '100k']);
  const report = await judgeDatabaseRules({ rubrics: [PREVIEW, STRAY], readRows,
    subjects: [{ kind: 'media-file', path: heavy, role: 'review' }, { kind: 'media-file', path: light, role: 'review' }, { kind: 'media-file', path: heavy, role: 'final' }, { kind: 'media-file', path: join(here, 'gone.mp4'), role: 'review' }] });
  assert.deepEqual(report.findings.map(finding => finding.subject), [heavy]);
  assert.equal(report.findings[0].values.height, 180);
  assert.match(report.findings[0].says, /^heavy\.mp4 is 180p at /);
  assert.equal(report.verdicts.length, 3);
  assert.deepEqual(report.refused.map(one => [one.rubric, one.subject]), [['preview', join(here, 'gone.mp4')]]);
});

test('a checkout holding more bytes outside git (outputs, scratch) than in it fails; one holding only source passes', async () => {
  const run = (cwd, ...args) => assert.equal(spawnSync('git', args, { cwd }).status, 0);
  const heavy = join(here, 'heavy-checkout'), clean = join(here, 'clean-checkout');
  for (const path of [heavy, clean]) { mkdirSync(path); run(path, 'init', '-q'); writeFileSync(join(path, 'source.txt'), 'x'.repeat(1000)); run(path, 'add', 'source.txt'); }
  mkdirSync(join(heavy, 'outputs')); writeFileSync(join(heavy, 'outputs', 'render.bin'), Buffer.alloc(40e6));
  const report = await judgeDatabaseRules({ rubrics: [CHECKOUT], readRows, subjects: [{ kind: 'repository', path: heavy }, { kind: 'repository', path: clean }] });
  assert.deepEqual(report.findings.map(finding => finding.subject), [heavy]);
  assert.deepEqual(report.verdicts.map(verdict => verdict.accepted), [false, true]);
  assert.match(report.findings[0].says, /^heavy-checkout: 0\.04 GB untracked against /);
});
