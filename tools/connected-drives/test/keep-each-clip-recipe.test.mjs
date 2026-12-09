// workflow:keep-each-clip-on-a-camera-card: the kept row (read-data/keep-each-clip-on-a-camera-card.recipe.json is its
// declared copy) reads a card's clips with tool:read-a-camera-card-index, checks each against Files and keeps the held
// ones as footage through workflow:keep-a-thing. These tests hold the row's shape and the reader's answer for the cards
// the row must handle: a camera card (proxy and thumbnail folders never listed) and a drive that is no camera card.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCameraCardIndex } from '../read-data/camera-card-index.mjs';

const row = JSON.parse(readFileSync(new URL('../read-data/keep-each-clip-on-a-camera-card.recipe.json', import.meta.url), 'utf8'));
const { definition } = row;
const keepOne = definition.uses.find(use => use.id === `${definition.id}:keep-one-clip`);
const stepsOf = workflow => Object.fromEntries(workflow.steps.map(step => [step.id, step]));

const sidecar = created => `<NonRealTimeMeta><Duration value="240"/><CreationDate value="${created}"/><Device manufacturer="Sony" modelName="ILCE-7M4"/></NonRealTimeMeta>`;
function pretendDrive(layout) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'keep-clips-')));
  for (const [path, body] of Object.entries(layout)) {
    const full = join(root, path);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, body);
  }
  return root;
}
const drive = root => ({ target: root, devices: [{ mount: root, name: 'card', real: root }] });

test('the row reads the card, loops over its clips one at a time, and keeps each through keep-a-thing', () => {
  const steps = stepsOf(definition);
  assert.equal(steps.read.config.name, 'tool:read-a-camera-card-index');
  assert.equal(steps['keep-each-clip'].kind, 'loop');
  assert.equal(steps['keep-each-clip'].config.parallel, false);
  assert.equal(steps['keep-each-clip'].config.source.select.path, 'output.clips');
  assert.equal(steps['keep-each-clip'].config.definition_id, keepOne.id);
  const one = stepsOf(keepOne);
  assert.equal(one.keep.config.definition_id, 'workflow:keep-a-thing');
  assert.equal(one.keep.config.inputs.kind, 'footage');
});

test('a clip Files does not hold is skipped before the keep step, so a send never runs under the keep lock', () => {
  const one = stepsOf(keepOne);
  assert.equal(one.held.config.name, 'tool:your-files');
  assert.equal(one.held.config.input.call.name, 'find_file');
  assert.deepEqual(keepOne.edges.filter(edge => edge.from === 'held').map(edge => [edge.from, edge.to, edge.kind]), [['held', 'keep', 'always'], ['held', 'not-held', 'on_failure']]);
  assert.equal(one['not-held'].kind, 'return');
  // The keep step never carries a path of bytes to send: no tool of the row sends a file.
  assert.ok(!JSON.stringify(definition).includes('send-a-local-file'));
});

test('a kept clip leaves the card only after it is identified, Files answers for that identity, and the card holds a grant', () => {
  const one = stepsOf(keepOne);
  const edges = keepOne.edges.map(edge => `${edge.from}>${edge.to}:${edge.kind}`);
  for (const edge of ['keep>identify:always', 'identify>held-by-identity:always', 'held-by-identity>remove:always', 'identify>not-removed:on_failure', 'held-by-identity>not-removed:on_failure', 'remove>not-removed:on_failure']) {
    assert.ok(edges.includes(edge), edge);
  }
  assert.equal(one.identify.config.name, 'tool:identify-a-file-on-a-card');
  assert.equal(one['held-by-identity'].config.name, 'tool:your-files');
  assert.equal(one['held-by-identity'].config.input.call.arguments.name_or_identity.select.path, 'output.identity', 'Files is asked by the bytes read from the card, not by the clip name');
  assert.equal(one.remove.config.name, 'tool:remove-a-file-files-holds-from-a-card');
  const given = one.remove.config.input;
  assert.equal(given.held.select.key, 'held-by-identity');
  assert.equal(given.identity.select.key, 'identify');
  assert.equal(given.granted_cards.select.path, 'granted_cards', 'the grant is the row\'s DATA, read at every run');
  assert.equal(given.computer['change-a-folder'].folder.select.path, 'item.card', 'the engine is handed the clip\'s own card as the one folder it may change');
  assert.equal(one['not-removed'].kind, 'return', 'a card without a grant keeps every file and the pass goes on');
});

test('the grant is DATA on the wake: one card by its volume identity, who gave it and why, decided once', () => {
  const { granted_cards: granted } = row.fires_when[0].input;
  assert.equal(granted.length, 1);
  assert.match(granted[0].volume_identity, /^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/);
  assert.ok(granted[0].granted_by.length > 2, 'who gave it is kept');
  assert.ok(granted[0].reason.length > 20, 'the person\'s own words are kept with the grant');
  assert.ok(!JSON.stringify(definition).includes(granted[0].volume_identity), 'no card is named in the steps');
});

test('the owner of the footage and the reason for it are DATA on the wake, never in the steps', () => {
  const wake = row.fires_when[0];
  assert.equal(wake.input.owner, 'OWNER-ID');
  assert.equal(wake.input.owner_database, 'OWNER-DATABASE');
  assert.ok(wake.input.owner_why.length > 20);
  assert.ok(!JSON.stringify(definition).includes('OWNER-ID'));
});

test('a camera card answers its index folder clips only; its proxy and thumbnail folders are never listed', async () => {
  const root = pretendDrive({
    'M4ROOT/CLIP/C0001.MP4': 'clip one', 'M4ROOT/CLIP/C0001M01.XML': sidecar('2026-10-20T13:19:22-06:00'),
    'M4ROOT/SUB/C0001S03.MP4': 'proxy', 'M4ROOT/THMBNL/C0001T01.JPG': 'thumbnail',
    'PRIVATE/SONY/x.dat': 'private', 'AVF_INFO/AVIN0001.INP': 'info',
  });
  const answer = await readCameraCardIndex(drive(root));
  rmSync(root, { recursive: true });
  assert.deepEqual(answer.clips.map(clip => clip.name), ['C0001.MP4']);
  assert.deepEqual(answer.clips.map(clip => clip.card), [root], 'each clip names its card, the one folder a removal is granted');
  assert.ok(answer.clips.every(clip => !/\/(SUB|THMBNL|PRIVATE|AVF_INFO)\//.test(clip.path)));
});

test('a drive that is no camera card answers no clips, so the loop runs zero times', async () => {
  const root = pretendDrive({ 'Documents/notes.txt': 'words', 'Movies/holiday.mp4': 'a movie that is no camera clip' });
  const answer = await readCameraCardIndex(drive(root));
  rmSync(root, { recursive: true });
  assert.deepEqual(answer.clips, []);
  assert.deepEqual(answer.sessions, []);
});

test('a clip with no sidecar is still answered, dated by its modified time', async () => {
  const root = pretendDrive({ 'M4ROOT/CLIP/C0002.MP4': 'clip two' });
  const answer = await readCameraCardIndex(drive(root));
  rmSync(root, { recursive: true });
  assert.equal(answer.clips.length, 1);
  assert.equal(answer.clips[0].sidecar, null);
  assert.match(answer.clips[0].kept_name, /^\/\d{4}-\d{2}-\d{2}\/C0002\.MP4$/);
});
