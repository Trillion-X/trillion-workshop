// tool:merge-edits-by-replaying-their-plans: plans of one edit merge by replaying their operations onto the base; their order
// never decides the result (checked against each other first, then applied both ways), and every clash is a conflict with its
// reason, never a silent reorder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { applyEditOperations } from '../do-work/prepare-revision.mjs';
import { deriveEdit, placeOf, plansAgainstEachOther, replayPlans } from '../do-work/replay-plans.mjs';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';

const CONTENT_IDENTITY = fileURLToPath(new URL('../../content-identity/read-data', import.meta.url));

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
// Each plan is asked for by the person's own words: a row of theirs recording the parts it asks for, cited by every op.
const PERSON = 'Brian';
const saidFor = (ref, parts) => ({ person: PERSON, rows: [{ id: `seed:${ref}`, by: PERSON, words: 'Change these parts, please.', parts }] });
const asked = (ref, ops, parts) => ({ ref, said: saidFor(ref, parts), ops: ops.map(op => ({ ...op, cites: [{ row: `seed:${ref}`, words: 'change these parts' }] })) });
const framing = { op: 'change-framing', span: '03', framing: { layout: 'crop-to-fill', source_crop_px: [560, 0, 608, 1080] }, why: 'Keep the racket in frame.' };

test('three plans that touch different things replay to the edit each would make, and the same bytes in either order', t => {
  const at = folder(t), base = baseEdit(at), voice = media(at, 'ming.wav', 'ming');
  const plans = [
    asked('try/ming', [{ op: 'replace-narration', row: 0, artifact: voice.path, artifact_identity: voice.identity, text: 'Do you swing super hard?', why: 'His line.' }], ['narration 0']),
    asked('try/framing', [framing], ['span 03']),
    asked('try/zone', [{ op: 'set-edit-field', field: 'safe_zone', value: zone, why: 'Every vertical platform.' }], ['field safe_zone']),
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
  const got = replayPlans({ base, plans: [asked('try/a', [framing], ['span 03']), asked('try/b', [other], ['span 03'])], out: join(at, 'out') });
  assert.match(got.conflict, /try\/a and try\/b both name span 03/);
});

test('a plan that takes out a row renumbers the rows after it, so a plan naming one of them conflicts', t => {
  const at = folder(t), base = baseEdit(at), voice = media(at, 'v.wav', 'v');
  const got = replayPlans({ base, plans: [
    asked('try/drop', [{ op: 'remove-narration', row: 0, why: 'Not needed.' }], ['narration 0']),
    asked('try/line', [{ op: 'replace-narration', row: 1, artifact: voice.path, artifact_identity: voice.identity, text: 'Part 1.', why: 'New take.' }], ['narration 1']),
  ], out: join(at, 'out') });
  assert.match(got.conflict, /try\/drop takes out or splits narration row 0, which renumbers narration row 1 that try\/line names/);
});

test('a plan that changes the cut\'s length before a time another plan places something at conflicts', t => {
  const at = folder(t), base = baseEdit(at), hit = media(at, 'hit.wav', 'whoosh');
  const got = replayPlans({ base, plans: [
    asked('try/cut', [{ op: 'remove', span: '02', from: 0, to: 0.5, why: 'A dead half second.' }], ['span 02']),
    asked('try/hit', [{ op: 'add-placement', role: 'effect', artifact: hit.path, artifact_identity: hit.identity, start: 5, why: 'The whoosh.' }], ['narration new']),
  ], out: join(at, 'out') });
  assert.match(got.conflict, /try\/cut changes the cut's time from 2 s, and try\/hit places ops\[0\] add-placement at 5 s/);
});

test('two plans adding to the end of the same list conflict, since the order would decide which comes first', t => {
  const at = folder(t), base = baseEdit(at), a = media(at, 'a.wav', 'a'), b = media(at, 'b.wav', 'b');
  const add = (m, start) => ({ op: 'add-placement', role: 'effect', artifact: m.path, artifact_identity: m.identity, start, why: 'An effect.' });
  const got = replayPlans({ base, plans: [asked('try/a', [add(a, 1)], ['narration new']), asked('try/b', [add(b, 1.2)], ['narration new'])], out: join(at, 'out') });
  assert.match(got.conflict, /both add to the end of the narration/);
});

test('the derive call reads the base edit and the plans beside it from Files, replays only plans on that base, and keeps the edit', async t => {
  const at = folder(t), base = baseEdit(at), held = new Map(), kept = [];
  const keep = value => { const bytes = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)); const id = makeHashCodeHexFromBytes(bytes); held.set(id, bytes); return id; };
  const baseId = keep(base);
  const hooks = { readBytes: async id => held.get(id) ?? null, keepBytes: async bytes => { kept.push(bytes); return keep(Buffer.from(bytes).toString('utf8')); } };
  const content = { files: {
    'src/timeline/edit.json': baseId,
    'src/timeline/plans/try/framing.json': keep({ version: 1, base: { edl_identity: baseId }, ...asked('try/framing', [framing], ['span 03']), ref: undefined }),
    'src/timeline/plans/try/zone.json': keep({ version: 1, base: { edl_identity: baseId }, ...asked('try/zone', [{ op: 'set-edit-field', field: 'safe_zone', value: zone, why: 'Zone.' }], ['field safe_zone']), ref: undefined }),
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

  const path = 'files["src/timeline/edit.json"]';
  const receiptPath = 'files["src/timeline/plans/main.json"]';
  const request = { path, content, together: [path, receiptPath] };
  const withReceipt = await deriveEdit(request, hooks, at);
  assert.equal(withReceipt.values[path], answer.value);
  const receiptIdentity = withReceipt.values[receiptPath];
  const keptReceipt = JSON.parse(held.get(receiptIdentity).toString('utf8'));
  assert.deepEqual(keptReceipt, {
    protocol: receipt.protocol,
    base: baseId,
    plans: receipt.plans,
    order: ['try/framing', 'try/zone'],
    reverse_order_same: true,
    edl: { identity: answer.value },
  });
  const inheritedReceipt = { files: { ...content.files, 'src/timeline/plans/main.json': receiptIdentity } };
  assert.deepEqual(await deriveEdit({ ...request, content: inheritedReceipt }, hooks, at), withReceipt);
  const branchReceiptPath = 'files["src/timeline/plans/try/framing.json"]';
  const intoBranch = await deriveEdit({ ...request, together: [path, branchReceiptPath] }, hooks, at);
  assert.deepEqual(intoBranch.values, { [path]: answer.value, [branchReceiptPath]: receiptIdentity });

  const beforeRefusal = kept.length;
  const invalid = await deriveEdit({ ...request, together: [path, 'files["unrelated.json"]'] }, hooks, at);
  assert.match(invalid.conflict, /receipt must be a JSON file under src\/timeline\/plans/);
  assert.equal(kept.length, beforeRefusal);
});

test('a plan whose operation cites a lead\'s brief, not the person\'s words, does not merge (v30 cut-away on the approved span 02)', t => {
  const at = folder(t), base = baseEdit(at);
  const brief = { op: 'cut-away', span: '02', from: 0, to: 1, clip: { crop: { w: 1080, h: 960, x: 0, y: 960 }, reframe: { fill_mode: 'blur' } }, why: 'The brief lists federer as a fix.' };
  const plan = { ref: 'try/federer', said: { person: PERSON, rows: [{ id: 'message:team-lead:v30-brief', by: 'team-lead', words: 'Fixes: federer, captions.' }] },
    ops: [{ ...brief, cites: [{ row: 'message:team-lead:v30-brief', words: 'federer' }] }] };
  const got = replayPlans({ base, plans: [plan, asked('try/framing', [framing], ['span 03'])], out: join(at, 'out') });
  assert.match(got.conflict, /The plan of try\/federer does not apply to the base edit: .*words of team-lead, not of Brian/);
});

test('a plan that takes out a word the person said, which their cited words do not name, does not merge (v31 removed his So)', t => {
  const at = folder(t), base = baseEdit(at), rec = '1f:' + '7'.repeat(64);
  base.audio_graph.narration[1] = { artifact: join(at, 'c2979.wav'), start: 3, in: 0, out: 3, name: 'so then', recording: { identity: rec, in: 10 } };
  writeFileSync(join(at, 'C2979.words.json'), JSON.stringify({ source: rec, words: [{ text: 'so', start: 11, end: 11.3 }] }));
  const plan = { ...asked('try/so', [{ op: 'remove-narration-range', row: 1, from: 3.95, to: 4.35, why: 'A reviewer found it unneeded.' }], ['narration 1']), words_folder: at };
  const got = replayPlans({ base, plans: [plan], out: join(at, 'out') });
  assert.match(got.conflict, /The plan of try\/so does not apply to the base edit: The batch removes words the person said .*"so" at 11 s/);
});

// Measured Dec 9 2026: the replay drew the captions in both orders, 43 s and 45 s of an 88 s replay. A request drawn once is
// copied for the other order, not drawn again, and the edit is the same either way.
test('a captions request drawn by the forward order is not drawn again for the reverse order, and each order holds its own drawn files', t => {
  const at = folder(t), base = baseEdit(at), draws = join(at, 'draws.log');
  const entry = join(at, 'workshop/tools/render-a-motion-graphics-overlay/do-work/render_a_motion_graphics_overlay.py');
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, `import json, os, sys\nsys.path.insert(0, ${JSON.stringify(CONTENT_IDENTITY)})\nfrom made_from import identity_of_bytes, record_made_from\ntext = sys.stdin.read()\nreq = json.loads(text)\nopen(${JSON.stringify(draws)}, "a").write("x")\nos.makedirs(req["out"], exist_ok=True)\n` +
    'open(os.path.join(req["out"], "overlay.mov"), "w").write("drawn " + str(len(req["spec"]["events"])))\n' +
    'record_made_from(os.path.join(req["out"], "overlay.mov"), tool="tool:render-a-motion-graphics-overlay", recipe=identity_of_bytes(text.encode()))\n' +
    'print(json.dumps({"result": {"id": req["spec"]["id"], "overlay": os.path.join(req["out"], "overlay.mov")}}))\n');
  const request = join(at, 'overlay-request.json');
  const line = { id: 'cap', type: 'boxed_words', text: 'Do you swing hard', times: [0.1, 0.4, 0.8, 1.2], ends: [0.4, 0.8, 1.2, 1.6], out: 2 };
  writeFileSync(request, JSON.stringify({ assets: at, root: at, settings: {}, spec: { id: 'v25', duration_s: 7.5, events: [line] } }));
  const captions = { workshop: join(at, 'workshop'), request, request_identity: makeHashCodeHexFromBytes(readFileSync(request)) };
  const plans = [
    asked('try/captions', [{ op: 'replace-overlay', overlay: 0, captions, why: 'The hook words changed.' }], ['overlay 0']),
    asked('try/framing', [framing], ['span 03']),
  ];
  const geometryOf = () => ({ frame: { width: 1080, height: 1920 }, clips: [{ id: 'whole', at: 0, secs: 7.5, output: { x: 0, y: 0, w: 1080, h: 1920 } }] });
  const got = replayPlans({ base, plans, out: join(at, 'out'), geometryOf });
  assert.equal(got.conflict, undefined, got.conflict);
  assert.equal(readFileSync(draws, 'utf8'), 'x', 'the renderer ran once for the two orders');
  assert.equal(got.edl.video_overlays[0].source_path, join(at, 'out/forward/overlay-0/drawn/overlay.mov'));
  assert.equal(readFileSync(join(at, 'out/reverse/overlay-1/drawn/overlay.mov'), 'utf8'), 'drawn 1');
  assert.match(readFileSync(join(at, 'out/reverse/overlay-1/overlay-stdout.txt'), 'utf8'), /out\/reverse\/overlay-1\/drawn\/overlay\.mov/);
  // The captions are drawn inside the edit's safe zone, so a request is the same only when the zone is: with a zone plan the
  // forward order (captions before the zone) draws without it and the reverse order (zone first) draws within it, two requests.
  const other = replayPlans({ base, plans: [asked('try/zone', [{ op: 'set-edit-field', field: 'safe_zone', value: zone, why: 'Zone.' }], ['field safe_zone']), ...plans], out: join(at, 'second'), geometryOf });
  assert.equal(other.conflict, undefined, other.conflict);
  assert.equal(readFileSync(draws, 'utf8'), 'xxx', 'two requests that differ are two draws, each drawn once');
});
