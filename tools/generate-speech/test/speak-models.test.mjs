// A run granted a models folder reads its speech model from that folder, offline, whichever of the three shapes the
// person granted: a Hugging Face home (holding hub/), the hub cache itself, or the one model's own folder.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { hubOf, localModel, speakerEnvironment, withLocalModels } from '../read-data/speak.mjs';

const NAME = 'some-org/Some-Speech-Model-1B';
const FOLDER = 'models--some-org--Some-Speech-Model-1B';

function home() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'speak-models-'));
  const own = path.join(root, 'hub', FOLDER);
  mkdirSync(path.join(own, 'refs'), { recursive: true });
  mkdirSync(path.join(own, 'snapshots', 'abc123'), { recursive: true });
  writeFileSync(path.join(own, 'refs', 'main'), 'abc123\n');
  return { root, own, snapshot: path.join(own, 'snapshots', 'abc123') };
}

test('the model is found in a Hugging Face home, a hub cache, or its own folder', () => {
  const { root, own, snapshot } = home();
  try {
    assert.equal(localModel(NAME, root), snapshot);
    assert.equal(localModel(NAME, path.join(root, 'hub')), snapshot);
    assert.equal(localModel(NAME, own), snapshot);
    assert.equal(hubOf(root), path.join(root, 'hub'));
    assert.equal(hubOf(path.join(root, 'hub')), path.join(root, 'hub'));
    assert.equal(hubOf(own), path.join(root, 'hub'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a model the folder does not hold, a local path, or no grant is left as named', () => {
  const { root } = home();
  try {
    assert.equal(localModel('other-org/Other-Model', root), null);
    assert.equal(localModel('/somewhere/a-model', root), null);
    assert.equal(localModel(NAME, null), null);
    const say = { say: { text: 'hi', model: 'other-org/Other-Model' } };
    assert.deepEqual(withLocalModels(say, root), say);
    assert.equal(withLocalModels(say, null), say);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the request names the local snapshot and the program runs offline on the granted cache', () => {
  const { root, snapshot } = home();
  try {
    assert.equal(withLocalModels({ say: { text: 'hi', model: NAME } }, root).say.model, snapshot);
    assert.equal(withLocalModels({ reference: { recording: 'r.wav', hear_model: NAME } }, root).reference.hear_model, snapshot);
    const env = speakerEnvironment({ env: { KEEP: '1' } }, root);
    assert.deepEqual([env.KEEP, env.HF_HUB_CACHE, env.HF_HUB_OFFLINE], ['1', path.join(root, 'hub'), '1']);
    assert.equal(speakerEnvironment({ env: { KEEP: '1' } }, null).HF_HUB_OFFLINE, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a voice row hands its reference sound in as a file the engine copies into the run', async () => {
  const { readFileSync } = await import('node:fs');
  const rows = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8')).records;
  const say = rows.find(row => row.payload?.id === 'tool:say-with-a-voice-model').payload;
  assert.equal(say.input_schema.properties.voices.items.properties.values.properties.reference.format, 'namespace-file');
});

test('several grants each name one model folder, and a model is read from whichever holds it', async () => {
  const { folders } = await import('../read-data/speak.mjs');
  const first = home();
  const other = mkdtempSync(path.join(os.tmpdir(), 'speak-models-'));
  const otherOwn = path.join(other, 'hub', 'models--other-org--Other-Model');
  mkdirSync(path.join(otherOwn, 'refs'), { recursive: true });
  mkdirSync(path.join(otherOwn, 'snapshots', 'def456'), { recursive: true });
  writeFileSync(path.join(otherOwn, 'refs', 'main'), 'def456\n');
  try {
    const both = [first.own, otherOwn];
    assert.deepEqual(folders(both), both);
    assert.deepEqual(folders(first.own), [first.own]);
    assert.deepEqual(folders(null), []);
    assert.equal(localModel(NAME, both), first.snapshot);
    assert.equal(localModel('other-org/Other-Model', both), path.join(otherOwn, 'snapshots', 'def456'));
    assert.equal(localModel('third-org/Third-Model', both), null);
    assert.equal(speakerEnvironment({ env: {} }, both).HF_HUB_CACHE, path.join(first.root, 'hub'));
  } finally { rmSync(first.root, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true }); }
});

test('the grant may be one object or a list of them', async () => {
  const { readFileSync } = await import('node:fs');
  const rows = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8')).records;
  const say = rows.find(row => row.payload?.id === 'tool:say-with-a-voice-model').payload;
  const grant = say.input_schema.properties.computer.properties['start-a-program'];
  assert.deepEqual(grant.oneOf.map(shape => shape.type), ['object', 'array']);
  assert.deepEqual(grant.oneOf[1].items, grant.oneOf[0]);
});
