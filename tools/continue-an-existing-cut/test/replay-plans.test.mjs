// tool:merge-edits-by-replaying-their-plans: plans of one edit merge by replaying their operations onto the base; their order
// never decides the result (checked against each other first, then applied both ways), and every clash is a conflict with its
// reason, never a silent reorder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applyEditOperations } from '../do-work/prepare-revision.mjs';
import { deriveEdit, placeOf, plansAgainstEachOther, replayPlans } from '../do-work/replay-plans.mjs';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';

function folder(t) {
  const at = mkdtempSync(join(tmpdir(), 'replay-plans-'));
  t.after(() => rmSync(at, { recursive: true, force: true }));
  return at;
}
const media = (at, name, body) => { const path = join(at, name); writeFileSync(path, body); return { path, identity: makeHashCodeHexFromBytes(Buffer.from(body)) }; };
const span = (id, at, frames) => ({ id, kind: 'clip', source: join(at, `${id}.mp4`), in: 0, out: frames / 30, frames, muted: true });
// 01 0-2 s, 02 2-3.5 s, 03 3.5-6.5 s, 04 6.5-7.5 s; rows at 0, 3 and 6.6 s.
const baseEdit = at => ({
  encode: { width: 1080, height: 1920, fps: '30/1' },
  spine: { segments: [span('01', at, 60), span('02', at, 45), span('03', at, 90), span('04', at, 30)] },
  audio_graph: { narration: [{ artifact: join(at, 'one.wav'), start: 0, name: 'Do you swing hard?' }, { artifact: join(at, 'two.wav'), start: 3, name: 'Part 1.' },
    { artifact: join(at, 'three.wav'), start: 6.6, name: 'The end.' }] },
  video_overlays: [{ source_path: join(at, 'overlay.mov'), start: 0 }],
});
const zone = { x0: 120, x1: 780, y0: 288, y1: 1130, frame: { width: 1080, height: 1920 } };
const framing = { op: 'change-framing', span: '03', framing: { layout: 'crop-to-fill', source_crop_px: [560, 0, 608, 1080] }, why: 'Keep the racket in frame.' };

test('three plans that touch different things replay to the edit each would make, and the same bytes in either order', t => {
  const at = folder(t), base = baseEdit(at), voice = media(at, 'ming.wav', 'ming');
  const plans = [
    { ref: 'try/ming', ops: [{ op: 'replace-narration', row: 0, artifact: voice.path, artifact_identity: voice.identity, text: 'Do you swing super hard?', why: 'His line.' }] },
    { ref: 'try/framing', ops: [framing] },
    { ref: 'try/zone', ops: [{ op: 'set-edit-field', field: 'safe_zone', value: zone, why: 'Every vertical platform.' }] },
  ];
  assert.deepEqual(plansAgainstEachOther(base, plans), []);
  const one = replayPlans({ base, plans, out: join(at, 'one') });
  const other = replayPlans({ base, plans: [...plans].reverse(), out: join(at, 'other') });
  assert.equal(one.conflict, undefined, one.conflict);
  assert.deepEqual(one.refs, ['try/framing', 'try/ming', 'try/zone']);
  assert.equal(JSON.stringify(one.edl), JSON.stringify(other.edl));
  const alone = plans.map(plan => applyEditOperations(base, plan.ops).edl);
  assert.deepEqual(one.edl.audio_graph.narration[0], alone[0].audio_graph.narration[0]);
  assert.deepEqual(one.edl.spine.segments[2], alone[1].spine.segments[2]);
  assert.deepEqual(one.edl.safe_zone, zone);
  assert.deepEqual(one.edl.audio_graph.narration.slice(1), base.audio_graph.narration.slice(1));
});

test('two plans naming the same span conflict with that reason', t => {
  const at = folder(t), base = baseEdit(at);
  const other = { ...framing, framing: { layout: 'crop-to-fill', source_crop_px: [500, 0, 608, 1080] }, why: 'Another crop.' };
  const got = replayPlans({ base, plans: [{ ref: 'try/a', ops: [framing] }, { ref: 'try/b', ops: [other] }], out: join(at, 'out') });
  assert.match(got.conflict, /try\/a and try\/b both name span 03/);
});

test('a plan that takes out a row renumbers the rows after it, so a plan naming one of them conflicts', t => {
  const at = folder(t), base = baseEdit(at), voice = media(at, 'v.wav', 'v');
  const got = replayPlans({ base, plans: [
    { ref: 'try/drop', ops: [{ op: 'remove-narration', row: 0, why: 'Not needed.' }] },
    { ref: 'try/line', ops: [{ op: 'replace-narration', row: 1, artifact: voice.path, artifact_identity: voice.identity, text: 'Part 1.', why: 'New take.' }] },
  ], out: join(at, 'out') });
  assert.match(got.conflict, /try\/drop takes out or splits narration row 0, which renumbers narration row 1 that try\/line names/);
});

test('a plan that changes the cut\'s length before a time another plan places something at conflicts', t => {
  const at = folder(t), base = baseEdit(at), hit = media(at, 'hit.wav', 'whoosh');
  const got = replayPlans({ base, plans: [
    { ref: 'try/cut', ops: [{ op: 'remove', span: '02', from: 0, to: 0.5, why: 'A dead half second.' }] },
    { ref: 'try/hit', ops: [{ op: 'add-placement', role: 'effect', artifact: hit.path, artifact_identity: hit.identity, start: 5, why: 'The whoosh.' }] },
  ], out: join(at, 'out') });
  assert.match(got.conflict, /try\/cut changes the cut's time from 2 s, and try\/hit places ops\[0\] add-placement at 5 s/);
});

test('two plans adding to the end of the same list conflict, since the order would decide which comes first', t => {
  const at = folder(t), base = baseEdit(at), a = media(at, 'a.wav', 'a'), b = media(at, 'b.wav', 'b');
  const add = (m, start) => ({ op: 'add-placement', role: 'effect', artifact: m.path, artifact_identity: m.identity, start, why: 'An effect.' });
  const got = replayPlans({ base, plans: [{ ref: 'try/a', ops: [add(a, 1)] }, { ref: 'try/b', ops: [add(b, 1.2)] }], out: join(at, 'out') });
  assert.match(got.conflict, /both add to the end of the narration/);
});

test('the derive call reads the base edit and the plans beside it from Files, replays only plans on that base, and keeps the edit', async t => {
  const at = folder(t), base = baseEdit(at), held = new Map(), kept = [];
  const keep = value => { const bytes = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)); const id = makeHashCodeHexFromBytes(bytes); held.set(id, bytes); return id; };
  const baseId = keep(base);
  const hooks = { readBytes: async id => held.get(id) ?? null, keepBytes: async bytes => { kept.push(bytes); return keep(Buffer.from(bytes).toString('utf8')); } };
  const content = { files: {
    'src/timeline/edit.json': baseId,
    'src/timeline/plans/try/framing.json': keep({ version: 1, base: { edl_identity: baseId }, ops: [framing] }),
    'src/timeline/plans/try/zone.json': keep({ version: 1, base: { edl_identity: baseId }, ops: [{ op: 'set-edit-field', field: 'safe_zone', value: zone, why: 'Zone.' }] }),
    'src/timeline/plans/main.json': keep({ version: 1, base: { edl_identity: '1f:' + 'c'.repeat(64) }, ops: [{ op: 'remove-narration', row: 0, why: 'Long ago.' }] }),
    'src/evidence/source-words/C1.words.json': keep({ source: '1f:' + 'd'.repeat(64), words: [{ text: 'a', start: 1, end: 1.4 }] }),
  } };
  const answer = await deriveEdit({ path: 'files["src/timeline/edit.json"]', content }, hooks, at);
  assert.match(answer.value, /^1f:/);
  const edl = JSON.parse(held.get(answer.value).toString('utf8'));
  assert.deepEqual(edl.safe_zone, zone);
  assert.equal(edl.audio_graph.narration.length, 3);
  const replayed = join(at, 'replayed', (await import('node:fs')).readdirSync(join(at, 'replayed'))[0]);
  assert.equal(readFileSync(join(replayed, 'words', 'C1.words.json'), 'utf8'), held.get(content.files['src/evidence/source-words/C1.words.json']).toString('utf8'),
    'the project\'s saved words are laid beside the replay, so its room is judged against them');
  const receipt = JSON.parse(readFileSync(join(replayed, 'replay.json'), 'utf8'));
  assert.deepEqual(receipt.order, ['try/framing', 'try/zone']);
  assert.equal(kept.length, 1);
  assert.deepEqual(placeOf('files["a/b.json"]'), ['files', 'a/b.json']);
  assert.throws(() => placeOf('files.*'), /file of a file map/);
  const none = await deriveEdit({ path: 'files["src/timeline/edit.json"]', content: { files: { 'src/timeline/edit.json': baseId } } }, hooks, at);
  assert.match(none.conflict, /No plan names this edit as its base/);
});
