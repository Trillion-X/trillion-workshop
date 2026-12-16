import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { callerReadBudget, noLimitBytes, releaseCaller, releaseOf, reserveCallerRead } from '../../live-namespace/do-work/caller-read-budget.mjs';
import { PREVIEW_PREFIX, runFolderOfThisStep, runReadLabel } from '../do-work/files-road.mjs';
import { openVersion, startPlayer } from '../do-work/play-an-edit.mjs';
import { prepared } from './prepared.mjs';

// A run folder as wf keeps it: <seconds>-<number>-<workflow>, with who started it and the recipe it runs.
function runFolder(root, name, starter = 'ai:the-run-starter') {
  const folder = join(root, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'starter.json'), JSON.stringify(starter));
  writeFileSync(join(folder, 'definition.json'), JSON.stringify({ id: 'workflow:make-one-piece-of-content-from-audience-to-publish', steps: [] }));
  return folder;
}
const RUN = '1797273027-25976314088000';
const NAME = `${RUN}-workflow_make-one-piece-of-content-from-audience-to-publish`;

// One 4K span as a forehand short names it: C0240 from 59.9 s to 74.1 s, a 3840 x 2160 recording of 96.85 Mbps.
const SPAN_SECONDS = 74.1 - 59.9, SOURCE_MBPS = 96.85;
const spanBytes = Math.ceil(SPAN_SECONDS * SOURCE_MBPS * 1e6 / 8);
const edit4k = JSON.stringify({ encode: { width: 1080, height: 1920, fps: '30/1' }, spine: { segments: [{ id: 'racket-throw-behind', kind: 'clip',
  source: 'sources/C0240.MP4', identity: `1f:${'e'.repeat(64)}`, in: 59.9, out: 74.1, frames: 426, crop: { x: 1436, y: 775, w: 864, h: 1536 } }] } });

test('a run\'s preview label is released once to that run, with its recipe as lane and its starter as lead, and answered again after', () => {
  const root = mkdtempSync(join(tmpdir(), 'run-preview-label-'));
  const books = join(root, 'books');
  const run = runFolder(root, NAME);
  assert.deepEqual(runReadLabel(run, { folder: books }), { label: `${PREVIEW_PREFIX}-${RUN}`, run: RUN });
  const release = releaseOf(books, `preview-${RUN}`);
  assert.deepEqual({ ...release, released_at: null }, { label: `preview-${RUN}`, cap_bytes: noLimitBytes, lane: 'workflow:make-one-piece-of-content-from-audience-to-publish',
    lead: 'ai:the-run-starter', released_at: null, run: RUN });
  // A second preview of the same run (a later version) reads under the same label; the release is not written again.
  assert.deepEqual(runReadLabel(run, { folder: books }), { label: `preview-${RUN}`, run: RUN });
  assert.equal(releaseOf(books, `preview-${RUN}`).released_at, release.released_at);
});

test('a 4K span recipe reads its whole span under the run\'s label, where the old typed 12 MB label is refused before its first span ends', () => {
  const root = mkdtempSync(join(tmpdir(), 'run-preview-4k-'));
  const books = join(root, 'books');
  const { label } = runReadLabel(runFolder(root, NAME), { folder: books });
  // The span is about 172 MB of the recording: the allowance the run states is the recipe's, so every byte of it is granted.
  assert.ok(spanBytes > 170_000_000, String(spanBytes));
  const finish = reserveCallerRead(books, label, spanBytes);
  assert.equal(typeof finish, 'function', 'the span is granted');
  finish(spanBytes);
  // A preview made again after a correction reads the span again under the same label.
  reserveCallerRead(books, label, spanBytes)(spanBytes);
  assert.equal(callerReadBudget(books, label).direct, 2 * spanBytes);
  // The typed piece label the forehand shorts were refused under (12,000,000 bytes) holds less than a tenth of one span.
  releaseCaller(books, { label: 'play-an-edit-from-its-recipe:dec04-forehand-start-the-racket-throw-behind-you', cap_bytes: 12_000_000, lane: 'tool:play-an-edit-from-its-recipe', lead: 'ai:a-lead' });
  assert.equal(reserveCallerRead(books, 'play-an-edit-from-its-recipe:dec04-forehand-start-the-racket-throw-behind-you', spanBytes), null);
});

test('the version is read under the run\'s label and the stream is told the run, so the label bound to it serves it', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'run-preview-open-'));
  const started = [], asked = [];
  const editIdentity = makeHashCodeHexFromBytes(Buffer.from(edit4k)), source = `1f:${'e'.repeat(64)}`, unnamed = `1f:${'f'.repeat(64)}`;
  // The version's file map holds a recording the edit names and one it does not: only what the edit names is read.
  const map = { 'sources/C0240.MP4': source, 'sources/C0999.MP4': unnamed };
  const reads = {
    readHead: () => ({ head: `1f:${'b'.repeat(64)}`, editIdentity, files: {},
      readFiles: async names => { asked.push(...names); return Object.fromEntries(names.filter(name => map[name]).map(name => [name, map[name]])); } }),
    readSmall: () => Buffer.from(edit4k),
    startStream: async (identities, label, run) => { started.push({ identities, label, run }); return { address: identity => identity, admit: more => started.at(-1).identities.push(...more), stop() {} }; },
  };
  await openVersion({ database: 'd', piece: 'dec04-forehand-start-the-racket-throw-behind-you', ref: 'main', cache, filesCaller: { label: `preview-${RUN}`, run: RUN } }, reads);
  // The allowance is bounded by the recipe: the stream is opened for the edit and told the one recording its span names, never another.
  assert.ok(asked.includes('sources/C0240.MP4') && !asked.includes('sources/C0999.MP4'), JSON.stringify(asked));
  assert.deepEqual(started.map(one => one.identities.slice().sort()), [[editIdentity, source].sort()]);
  assert.deepEqual(started.map(({ label, run }) => ({ label, run })), [{ label: `preview-${RUN}`, run: RUN }]);
  // A piece's own label is bound to no run, as before.
  started.length = 0;
  await openVersion({ database: 'd', piece: 'dec04-forehand-start-the-racket-throw-behind-you', ref: 'main', cache: mkdtempSync(join(tmpdir(), 'run-preview-open-')) }, reads);
  assert.deepEqual(started.map(({ label, run }) => ({ label, run })), [{ label: 'play-an-edit-from-its-recipe:dec04-forehand-start-the-racket-throw-behind-you', run: null }]);
});

test('a run\'s review player reads its started piece under the run\'s label, and tells the stream the run', async () => {
  const root = mkdtempSync(join(tmpdir(), 'run-preview-player-'));
  const cache = join(root, 'p', 'preview-cache');
  const started = [];
  const reads = {
    readHead: ({ piece, ref }) => ({ thing: 'project_folder:' + piece, ref, head: `1f:${'a'.repeat(64)}`, generation: 1, parent: null,
      parentEditIdentity: null, files: {}, editIdentity: makeHashCodeHexFromBytes(Buffer.from(edit4k)) }),
    readSmall: () => Buffer.from(edit4k),
    startStream: async (identities, label, run) => { started.push({ label, run }); return { address: value => value, stop() {} }; },
    preparePreview: prepared(async () => { const out = join(cache, 'preview.mp4'); writeFileSync(out, 'fixture'); return { out, segments: 1, segments_reused: 1, rendered: [], flat_reused: true, bytes: 7, mbps: 0.1 }; }),
    listen: () => ({ stop() {} }),
    ask: async () => [],
  };
  const served = await startPlayer({ database: 'd', piece: 'p', cache, filesRun: { label: `preview-${RUN}`, run: RUN } }, reads);
  try {
    assert.ok(started.length >= 1, 'the started piece opened a stream');
    assert.deepEqual([...new Set(started.map(one => `${one.label}|${one.run}`))], [`preview-${RUN}|${RUN}`]);
  } finally { served.server.closeAllConnections(); served.server.close(); }
});

test('edge cases: another run\'s label, a folder that is not a run, a run with no starter, and --files-run with --files-caller are refused', () => {
  const root = mkdtempSync(join(tmpdir(), 'run-preview-edges-'));
  const books = join(root, 'books');
  // The label was released to another run: this run does not read under it.
  releaseCaller(books, { label: `preview-${RUN}`, cap_bytes: 1, lane: 'workflow:x', lead: 'ai:a-lead', run: '1-2' });
  assert.throws(() => runReadLabel(runFolder(root, NAME), { folder: books }), /released, but not to run/);
  assert.throws(() => runReadLabel(join(root, 'scratch'), { folder: books }), /is not a workflow run's folder/);
  assert.throws(() => runReadLabel(runFolder(root, '1797000000-1-workflow_x', ''), { folder: books }), /started_by is needed/);
  const unread = join(root, '1797000001-1-workflow_y');
  mkdirSync(unread);
  assert.throws(() => runReadLabel(unread, { folder: books }), /can not be read/);
  const player = fileURLToPath(new URL('../do-work/play-an-edit.mjs', import.meta.url));
  for (const serve of [['--serve', 'false'], []]) {
    const out = spawnSync(process.execPath, [player, '--piece', 'p', '--database', 'd', '--cache', root, '--files-run', join(root, NAME), ...serve,
      '--files-caller', 'play-an-edit-from-its-recipe:p'], { encoding: 'utf8' });
    assert.notEqual(out.status, 0);
    assert.match(out.stdout + out.stderr, /--files-run RUN_FOLDER replaces --files-caller/);
  }
});

test('a run\'s step that names no --files-run reads under its run\'s label: wf\'s WF_RUN finds the run folder, and none, or a WF_RUN with no folder, is refused', () => {
  // Dec 15 2026, 4:09 PM CST: checks#version-preview of run 1797338226-78975553431000 started the player with no --files-run, so it
  // read under the piece's own 12,000,000-byte label and was refused read_cap_reached on the music bed's sound.
  const home = mkdtempSync(join(tmpdir(), 'run-step-folder-'));
  const runs = join(home, 'runs');
  const run = runFolder(runs, NAME);
  runFolder(runs, '1797000000-7-workflow_a');
  runFolder(runs, '1797000000-7-workflow_b');
  assert.equal(runFolderOfThisStep({}), null, 'outside a run');
  assert.equal(runFolderOfThisStep({ WF_RUN: NAME, WF_HOME: home }), run, 'the folder name wf hands its step');
  assert.equal(runFolderOfThisStep({ WF_RUN: RUN, WF_HOME: home }), run, 'the run id alone');
  assert.throws(() => runFolderOfThisStep({ WF_RUN: '1797000000-8', WF_HOME: home }), /names no run folder/);
  assert.throws(() => runFolderOfThisStep({ WF_RUN: '1797000000-7', WF_HOME: home }), /names more than one run folder/);
  const books = join(home, 'books');
  assert.deepEqual(runReadLabel(runFolderOfThisStep({ WF_RUN: NAME, WF_HOME: home }), { folder: books }), { label: `preview-${RUN}`, run: RUN });
  assert.equal(releaseOf(books, `preview-${RUN}`).cap_bytes, noLimitBytes);
  // The player started inside the run takes the run's folder by itself, so a lane label named beside it is refused as with --files-run.
  const player = fileURLToPath(new URL('../do-work/play-an-edit.mjs', import.meta.url));
  for (const serve of [['--serve', 'false'], []]) {
    const out = spawnSync(process.execPath, [player, '--piece', 'p', '--database', 'd', '--cache', home, ...serve, '--files-caller', 'play-an-edit-from-its-recipe:p'],
      { encoding: 'utf8', env: { ...process.env, WF_RUN: NAME, WF_HOME: home } });
    assert.notEqual(out.status, 0);
    assert.match(out.stdout + out.stderr, /also when a run's step starts the player/);
  }
});
