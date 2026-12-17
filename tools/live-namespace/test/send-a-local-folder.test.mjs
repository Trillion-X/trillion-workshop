// send-a-local-folder.mjs over a real folder and a stand-in sender: the walker lists every file it may read with its
// BLAKE3 identity, never opens a git-tracked file, node_modules or a key file, and prints the manifest from the
// sender's answers (it uploads nothing itself).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile, open as openFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { sendLocalFolder, sendByTheSendRoad, blake3Hasher, placementOf } from '../do-work/send-a-local-folder.mjs';

async function fixture() {
  const folder = await mkdtemp(join(tmpdir(), 'send-a-local-folder-'));
  execFileSync('git', ['-C', folder, 'init', '-q']);
  await writeFile(join(folder, 'tracked.txt'), 'kept by git\n');
  execFileSync('git', ['-C', folder, 'add', 'tracked.txt']);
  execFileSync('git', ['-C', folder, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'one']);
  await writeFile(join(folder, '.env'), 'NOT_A_REAL_KEY=decoy\n');
  await mkdir(join(folder, 'node_modules', 'some-package'), { recursive: true });
  await writeFile(join(folder, 'node_modules', 'some-package', 'index.js'), 'module.exports = 1;\n');
  await mkdir(join(folder, 'renders', 'branch-2'), { recursive: true });
  const media = { 'clip.mp4': randomBytes(300_000), 'renders/branch-2/partial.mov': randomBytes(70_001), 'still.png': randomBytes(1_234) };
  for (const [name, bytes] of Object.entries(media)) await writeFile(join(folder, name), bytes);
  return { folder, media };
}

/** A sender that answers the way `send-files` does: held when the identity was kept before, else read back. */
function standInSender() {
  const kept = new Map(), asked = [];
  const send = async entries => {
    asked.push(entries.map(entry => entry.path));
    return entries.map(entry => {
      const held = kept.has(entry.identity);
      if (!held) kept.set(entry.identity, '/2026-12-17/' + basename(entry.path));
      return { path: entry.path, identity: entry.identity, bytes: entry.bytes, name: kept.get(entry.identity), ...(held ? { held: true } : { read_back: true }) };
    });
  };
  return { send, asked };
}

test('lists the 3 media files, skips the git-tracked file, node_modules and .env, and never opens .env', async () => {
  const { folder, media } = await fixture();
  try {
    const hasher = await blake3Hasher();
    const { send, asked } = standInSender();
    const opened = [];
    const open = async (path, flags) => {
      if (basename(path) === '.env') throw new Error('the decoy key file was opened');
      opened.push(basename(path));
      return openFile(path, flags);
    };
    const rules = [{ id: 'standing_rule:fixture-renders', facts: { match: { name_prefix: 'renders/' }, place: { owner: 'trillion', kind: 'renders', role: 'branch', group: 'fixture' } } }];
    const { lines, counts } = await sendLocalFolder({ folder, run: 'run-1', rules, send, open, hasher });
    assert.equal(counts.sent, 3);
    assert.equal(counts.recorded, 0);
    assert.deepEqual(counts.skipped, { git: 1, folder: 2, secret: 1, link: 0, other: 0 });
    assert.ok(!opened.includes('.env') && !opened.includes('tracked.txt') && !opened.includes('index.js'));
    assert.equal(asked.length, 1);
    assert.deepEqual(asked[0].map(path => basename(path)).sort(), ['clip.mp4', 'partial.mov', 'still.png']);
    assert.deepEqual(lines.map(line => line.bytes).sort((a, b) => a - b), Object.values(media).map(bytes => bytes.length).sort((a, b) => a - b));
    assert.ok(lines.every(line => /^1f:[0-9a-f]{64}$/.test(line.identity) && line.sent && line.existing_names.length === 0));
    const partial = lines.find(line => line.path.endsWith('partial.mov'));
    assert.deepEqual([partial.owner, partial.kind, partial.role, partial.group, partial.rule], ['trillion', 'renders', 'branch', 'fixture', 'standing_rule:fixture-renders']);
    assert.equal(lines.find(line => line.path.endsWith('still.png')).kind, 'unsorted');

    // The same folder again: every identity is held, so each file is only recorded.
    const again = await sendLocalFolder({ folder, run: 'run-2', rules, send, open, hasher });
    assert.equal(again.counts.sent, 0);
    assert.equal(again.counts.recorded, 3);
    assert.ok(again.lines.every(line => !line.sent && line.existing_names.length === 1));
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test('a file the sender did not read back is an error, never a manifest line', async () => {
  const { folder } = await fixture();
  try {
    const send = async entries => entries.map(entry => ({ path: entry.path, identity: entry.identity, name: '/x' }));
    await assert.rejects(sendLocalFolder({ folder, run: 'r', send }), /the send road kept no/);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test('a relative folder and a run that is not one word are refused before anything is read', async () => {
  const send = async () => { throw new Error('the sender was called'); };
  await assert.rejects(sendLocalFolder({ folder: 'relative/path', run: 'r', send }), /absolute/);
  await assert.rejects(sendLocalFolder({ folder: '/', run: '../x', send }), /one word/);
});

test('placement comes from the first standing rule that matches, else unsorted', () => {
  const rules = [{ id: 'a', facts: { match: { glob: '*.mp4' }, place: { owner: 'ethos', kind: 'footage', role: 'b_roll', group: '2026-12' } } }];
  assert.equal(placementOf(rules, { path: '/x/y/clip.mp4', rel: 'y/clip.mp4' }).kind, 'footage');
  assert.deepEqual(placementOf(rules, { path: '/x/notes.txt', rel: 'notes.txt' }), { owner: null, kind: 'unsorted', role: null, group: null, rule: null });
});

test('the road writes the list for the one existing sender and reads its answer lines', async () => {
  const state = await mkdtemp(join(tmpdir(), 'send-a-local-folder-state-'));
  try {
    const sender = join(state, 'fake-sender.mjs');
    await writeFile(sender, "import { readFileSync } from 'node:fs';\nconst list = process.argv[process.argv.indexOf('--list') + 1];\nfor (const line of readFileSync(list, 'utf8').split('\\n').filter(Boolean)) { const entry = JSON.parse(line); console.log(JSON.stringify({ ...entry, name: '/2026-12-17/x', read_back: true })); }\nconsole.error('totals');\n");
    const entries = [{ path: '/a/b.txt', identity: '1f:' + 'a'.repeat(64), bytes: 3 }];
    const answers = await sendByTheSendRoad({ state, program: '/not-used', sender })(entries);
    assert.deepEqual(answers.map(answer => [answer.path, answer.identity, answer.name, answer.read_back]), [['/a/b.txt', entries[0].identity, '/2026-12-17/x', true]]);
    assert.deepEqual(JSON.parse((await readFile(join(state, 'list.jsonl'), 'utf8')).trim()), entries[0]);
  } finally { await rm(state, { recursive: true, force: true }); }
});
