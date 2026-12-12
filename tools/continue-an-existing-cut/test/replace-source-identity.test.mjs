import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { applyEditOperations } from '../do-work/prepare-revision.mjs';

function fixture(t, pins) {
  const folder = mkdtempSync(join(tmpdir(), 'replacement-pins-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const keep = (name, body) => {
    const path = join(folder, name);
    writeFileSync(path, body);
    return { path, identity: makeHashCodeHexFromBytes(readFileSync(path)) };
  };
  const old = keep('prior.mp4', 'prior recording bytes'), replacement = keep('replacement.mp4', 'new recording bytes');
  const base = {
    encode: { width: 1080, height: 1920, fps: '30000/1001' },
    spine: { segments: [
      { id: 'changed', kind: 'clip', source: old.path, in: 2, out: 3.001, frames: 30, muted: true,
        crop: [0, 0, 320, 480], framing: { layout: 'crop-to-fill' },
        ...Object.fromEntries(pins.map(name => [name, old.identity])) },
      { id: 'kept', kind: 'clip', source: old.path, in: 4, out: 5.001, frames: 30, muted: true },
    ] },
    audio_graph: { narration: [{ artifact: 'held-original-speech.wav', in: 0.5, out: 2.502, start: 0, volume: 0.8 }],
      music: { artifact: 'held-music.wav', volume: 0.02 } },
    master_lufs: -16,
    video_overlays: [{ artifact: 'held-captions.mov', start: 0 }],
  };
  const op = { op: 'replace-source', span: 'changed', source: replacement.path, identity: replacement.identity,
    why: 'Use the explicitly selected replacement recording on the existing timeline.' };
  return { base, op, old, replacement };
}

for (const pins of [['identity'], ['identity', 'source_identity'], ['source_identity']]) {
  test(`replace-source keeps verified replacement pins consistent for ${pins.join(' and ')}`, t => {
    const f = fixture(t, pins), before = JSON.stringify(f.base);
    const result = applyEditOperations(f.base, [f.op]), changed = result.edl.spine.segments[0];
    assert.equal(changed.source, f.replacement.path);
    assert.equal(changed.source_identity, f.replacement.identity);
    if (pins.includes('identity')) assert.equal(changed.identity, f.replacement.identity);
    else assert.equal(Object.hasOwn(changed, 'identity'), false, 'Legacy segments do not gain another identity field');
    const expected = { ...f.base.spine.segments[0], source: f.replacement.path, source_identity: f.replacement.identity,
      ...(pins.includes('identity') ? { identity: f.replacement.identity } : {}) };
    assert.deepEqual(changed, expected, 'Only the source and its existing pins change');
    assert.deepEqual(result.edl.audio_graph, f.base.audio_graph);
    assert.deepEqual(result.edl.spine.segments[1], f.base.spine.segments[1]);
    assert.deepEqual(result.edl.video_overlays, f.base.video_overlays);
    assert.deepEqual(result.edl.encode, f.base.encode);
    assert.deepEqual(result.changes[0].before, f.base.spine.segments[0]);
    assert.deepEqual(result.changes[0].after, changed);
    assert.deepEqual(result.carried_over.spans.map(row => row.span), ['kept']);
    assert.equal(JSON.stringify(f.base), before, 'The original edit remains byte-for-byte unchanged');
  });
}

test('replacement still refuses wrong or malformed pins and changed replacement bytes before changing the edit', t => {
  const f = fixture(t, ['identity', 'source_identity']), before = JSON.stringify(f.base);
  assert.throws(() => applyEditOperations(f.base, [{ ...f.op, identity: f.old.identity }]), /not the file its identity names/);
  assert.throws(() => applyEditOperations(f.base, [{ ...f.op, identity: 'unverified' }]), /needs its Files identity/);
  writeFileSync(f.replacement.path, 'replacement changed after it was selected');
  assert.throws(() => applyEditOperations(f.base, [f.op]), /not the file its identity names/);
  assert.equal(JSON.stringify(f.base), before);
});

test('replacement keeps the existing frame-count refusal and exact fractional-rate source window', t => {
  const f = fixture(t, ['identity']), before = JSON.stringify(f.base);
  assert.throws(() => applyEditOperations(f.base, [{ ...f.op, in: 6, out: 8.002 }]), /keeps its 30 frames/);
  const changed = applyEditOperations(f.base, [{ ...f.op, in: 6, out: 7.001 }]).edl.spine.segments[0];
  assert.deepEqual([changed.in, changed.out, changed.frames], [6, 7.001, 30]);
  assert.equal(changed.identity, f.replacement.identity);
  assert.equal(JSON.stringify(f.base), before);
});
