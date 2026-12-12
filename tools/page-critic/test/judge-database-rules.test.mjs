// tools/page-critic/do-work/judge-database-rules.mjs: a rule's own SQL is run in each named database and its columns are the
// comparison's values; a miscalibrated rule is refused; a database without the table is not applicable, never a pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { judgeDatabaseRules, judgeNamedRules } from '../do-work/judge-database-rules.mjs';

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

// A workflow step's grade-rule check: the rule is named by id and read from its owner's rows; only the rows the step kept
// (only.values) are judged, and a kept value no row holds is a finding. Dec 9 2026, the speech voice-model rule.
const VOICE = { reads: { kind: 'thing-row', sql: 'select id as name, file, voice_model, not_ming from speech' }, says: 'Speech {name} was made with {voice_model}.',
  fails_when: [[{ op: 'eq', value: 'not_ming', than: true }]],
  calibration: [{ expect: true, values: { not_ming: true } }, { expect: false, values: { not_ming: false } }] };
const SPEECH = [
  { name: 'line-1', file: '1f:aa', voice_model: 'mlx-community/Ming-3.0-tts-tiny-bf16', not_ming: false },
  { name: 'line-2', file: '1f:bb', voice_model: 'mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit', not_ming: true },
];
const ruleRows = { 'grade_rule:voice': VOICE, 'grade_rule:page': PAGE_RULE };
const readNamed = async (database, sql, params) => {
  if (sql.includes("kind = 'grade_rule'")) {
    assert.equal(database, 'rules-db');
    return params[0].filter(id => ruleRows[id]).map(id => ({ id, facts: JSON.stringify(ruleRows[id]) }));
  }
  if (database === 'broken') throw new Error('connection refused');
  return SPEECH;
};
const named = (only, extra = {}) => judgeNamedRules({ rules: ['grade_rule:voice'], rules_in: 'rules-db', subjects: [{ kind: 'database', name: 'speech-db', only }], readRows: readNamed, ...extra });

test('a named rule judges only the rows the step kept: a kept Ming take holds', async () => {
  const report = await named({ column: 'file', values: ['1f:aa'] });
  assert.equal(report.held, true);
  assert.deepEqual(report.problems, []);
  assert.deepEqual(report.verdicts.map(verdict => [verdict.subject, verdict.accepted]), [['speech-db', true]]);
});

test('a kept take made with another model is a finding and the rule does not hold', async () => {
  const report = await named({ column: 'file', values: ['1f:aa', '1f:bb'] });
  assert.equal(report.held, false);
  assert.deepEqual(report.problems, ['Speech line-2 was made with mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit.']);
});

test('a kept value no row holds is a finding, never a pass by reading nothing', async () => {
  const report = await named({ column: 'file', values: ['1f:cc'] });
  assert.equal(report.held, false);
  assert.match(report.problems[0], /^1f:cc: no row of grade_rule:voice's reading of speech-db holds it as file/);
});

test('an only with no values, a missing rule row, a rule this judge cannot decide, and a failing read each refuse', async () => {
  assert.deepEqual((await named({ column: 'file', values: [] })).refused.map(one => one.why), ['only must name a column and at least one value of it to judge']);
  const missing = await judgeNamedRules({ rules: ['grade_rule:gone', 'grade_rule:page'], rules_in: 'rules-db', subjects: [{ kind: 'database', name: 'speech-db' }], readRows: readNamed });
  assert.equal(missing.held, false);
  assert.deepEqual(missing.refused.map(one => one.rubric), ['grade_rule:gone', 'grade_rule:page']);
  const broken = await judgeNamedRules({ rules: ['grade_rule:voice'], rules_in: 'rules-db', subjects: [{ kind: 'database', name: 'broken', only: { column: 'file', values: ['1f:aa'] } }], readRows: readNamed });
  assert.equal(broken.held, false);
  assert.deepEqual(broken.problems, ['grade_rule:voice (broken) refused: connection refused']);
  await assert.rejects(judgeNamedRules({ rules: [], rules_in: 'rules-db', subjects: [], readRows: readNamed }), /rules is required/);
  await assert.rejects(judgeNamedRules({ rules: ['grade_rule:voice'], rules_in: { credential_name: '' }, subjects: [], readRows: readNamed }), /rules_in is required/);
});

test('the rules may be read through a held connection, as a run\'s store names it', async () => {
  const asked = [];
  const report = await judgeNamedRules({ rules: ['grade_rule:voice'], rules_in: { credential_name: 'rules-db-connection' },
    subjects: [{ kind: 'database', name: 'speech-db', only: { column: 'file', values: ['1f:aa'] } }],
    readRows: async (database, sql, params) => { asked.push(database); return readNamed(sql.includes("kind = 'grade_rule'") ? 'rules-db' : database, sql, params); } });
  assert.equal(report.held, true);
  assert.deepEqual(asked, [{ credential_name: 'rules-db-connection' }, 'speech-db']);
});

// A cut kept in Files is named by its identity and probed through the Files range server, never copied (t11, Dec 9 2026).
test('a media file kept in Files is judged by its identity: its header is read through the range server, the role is handed in', { skip: !ffmpegHere }, async () => {
  const { readFileSync } = await import('node:fs');
  const { readMediaFile } = await import('../do-work/read-values-of-a-subject.mjs');
  const heavy = make('kept-heavy.mp4', 'nullsrc=s=320x180:r=10:d=3,geq=random(1)*255:128:128', ['-crf', '0']);
  const identity = '1f:' + 'ab'.repeat(32);
  const bytes = readFileSync(heavy);
  const asked = [];
  const read = async (named, offset, length) => {
    asked.push(named);
    assert.equal(named, identity);
    return { total: bytes.length, bytes: bytes.subarray(offset, Math.min(bytes.length, offset + length)) };
  };
  const [row] = await readMediaFile({ identity, role: 'preview', read });
  assert.equal(row.name, identity);
  assert.equal(row.role, 'preview');
  assert.equal(row.height, 180);
  assert.ok(row.mbps > 2);
  assert.ok(asked.length > 1);
  await assert.rejects(readMediaFile({ identity: 'not-an-identity', read }), /identity must be a Files identity/);
});

test('rules_of_kind judges every measured rule that reads that kind of subject, and an owner that keeps none refuses', { skip: !ffmpegHere }, async () => {
  const heavy = make('kind-heavy.mp4', 'nullsrc=s=320x180:r=10:d=3,geq=random(1)*255:128:128', ['-crf', '0']);
  const asked = [];
  const readKind = rows => async (database, sql, params) => { asked.push([database, params]); assert.match(sql, /reads'->>'kind' = \$1/); return rows; };
  const subjects = role => [{ kind: 'media-file', path: heavy, role }];
  const rows = [{ id: 'grade_rule:preview', facts: JSON.stringify(PREVIEW) }];
  const failing = await judgeNamedRules({ rules_of_kind: 'media-file', rules_in: 'rules-db', subjects: subjects('preview'), readRows: readKind(rows) });
  assert.equal(failing.held, false);
  assert.equal(failing.findings.length, 1);
  assert.deepEqual(asked, [['rules-db', ['media-file']]]);
  assert.equal((await judgeNamedRules({ rules_of_kind: 'media-file', rules_in: 'rules-db', subjects: subjects('final'), readRows: readKind(rows) })).held, true);
  const none = await judgeNamedRules({ rules_of_kind: 'media-file', rules_in: 'rules-db', subjects: subjects('final'), readRows: readKind([]) });
  assert.equal(none.held, false);
  assert.match(none.problems[0], /keeps no measured grade_rule row that reads a media-file/);
  await assert.rejects(judgeNamedRules({ rules_of_kind: 'media-file', rules: ['grade_rule:x'], rules_in: 'rules-db', subjects: [], readRows: readKind([]) }), /rules is required/);
});
