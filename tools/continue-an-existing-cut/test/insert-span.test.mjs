import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applyEditOperations, identityOfEntry, partOfChange, refuseWhatThePersonDidNotAsk, timelineOfEdit } from '../do-work/prepare-revision.mjs';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';

// A hook goes in front of the recorded footage as a span of its own, so the clone line laid over it never talks over the person's
// recorded words. With no operation that adds a span, a hook chosen before the edit could only be laid over the footage (Dec 13 2026).
function folder(t) {
  const at = mkdtempSync(join(tmpdir(), 'cut-insert-span-'));
  t.after(() => rmSync(at, { recursive: true, force: true }));
  return at;
}
const media = (at, name, body) => { const path = join(at, name); writeFileSync(path, body); return { path, identity: makeHashCodeHexFromBytes(Buffer.from(body)) }; };
const span = (id, source, frames, extra = {}) => ({ id, kind: 'clip', source, in: 10, out: 10 + frames / 30, frames, muted: true, ...extra });
function savedEdit(at) {
  return {
    encode: { width: 1080, height: 1920, fps: '30/1', crf: 14 },
    spine: { segments: [span('01', join(at, 'a.mp4'), 60, { grade: 'lut3d=file=slog3.cube', crop: { w: 882, h: 1568, x: 1603, y: 392 } }), span('02', join(at, 'b.mp4'), 45), span('03', join(at, 'c.mp4'), 90)] },
    audio_graph: { narration: [{ artifact: join(at, 'a.mp4'), start: 0, in: 10, out: 15.5, name: 'His recorded words' }, { artifact: join(at, 'bed.mp3'), role: 'music', start: 3.5, in: 0, out: 20, volume: 0.12 }] },
    video_overlays: [{ source_path: join(at, 'captions.mov'), start: 0 }], master_loudnorm: -16,
  };
}
const ROW = { id: 'seed:test:a-hook-before-the-footage', by: 'the-person', at: '2026-12-13T16:00:00Z', words: 'Put a hook before the footage.', parts: ['span new', 'narration new'] };
const cite = { row: ROW.id, words: 'a hook before the footage' };

test('insert-span puts the hook before span 01 from its own picture, muted, and every row from there starts that much later', t => {
  const at = folder(t), base = savedEdit(at), take = media(at, 'hook.wav', 'clone line');
  const ops = [
    { op: 'insert-span', before: '01', id: 'hook', clip: { in: 6, out: 8 }, why: 'The hook plays before the footage.', cites: [cite] },
    { op: 'add-placement', role: 'voice', artifact: take.path, artifact_identity: take.identity, start: 0, text: 'Do you keep mistiming the ball?', why: 'The clone says the hook.', cites: [cite] },
  ];
  const { edl, changes, carried_over } = applyEditOperations(base, ops);
  const [hook, ...rest] = edl.spine.segments;
  assert.deepEqual(hook, { id: 'hook', kind: 'clip', source: join(at, 'a.mp4'), in: 6, out: 8, frames: 60, muted: true, grade: 'lut3d=file=slog3.cube', crop: { w: 882, h: 1568, x: 1603, y: 392 } });
  assert.deepEqual(rest.map(s => identityOfEntry(s)), base.spine.segments.map(s => identityOfEntry(s)));
  assert.deepEqual(edl.audio_graph.narration.slice(0, 2).map(r => r.start), [2, 5.5]);
  assert.equal(edl.audio_graph.narration[2].start, 0);
  assert.deepEqual(edl.video_overlays, base.video_overlays);
  assert.equal(changes[0].inserted_seconds, 2);
  assert.equal(changes[0].at_seconds, 0);
  assert.equal(partOfChange(changes[0]), 'span new');
  assert.deepEqual(carried_over.spans.map(r => r.span), ['01', '02', '03']);
  assert.deepEqual(carried_over.narration.map(r => [r.narration, r.start]), [[0, { before: 0, after: 2 }], [1, { before: 3.5, after: 5.5 }]]);
  assert.deepEqual(timelineOfEdit(edl).segments.map(s => [s.span, s.start]), [['hook', 0], ['01', 2], ['02', 4], ['03', 5.5]]);
  const asked = refuseWhatThePersonDidNotAsk({ person: 'the-person', rows: [ROW] }, ops, changes);
  assert.deepEqual(asked.map(a => a.part), ['span new', 'narration new']);
});

test('insert-span between spans shifts only the rows that start after it; another file is pinned by its identity and starts bare', t => {
  const at = folder(t), base = savedEdit(at), card = media(at, 'card.mp4', 'a text card clip');
  const { edl, changes } = applyEditOperations(base, [
    { op: 'insert-span', before: '03', id: 'who-it-is-for', clip: { source: card.path, identity: card.identity, in: 0, out: 1.5 }, why: 'The who-it-is-for card.' },
  ]);
  assert.deepEqual(edl.spine.segments.map(s => s.id), ['01', '02', 'who-it-is-for', '03']);
  assert.deepEqual(edl.spine.segments[2], { kind: 'clip', id: 'who-it-is-for', source: card.path, in: 0, out: 1.5, source_identity: card.identity, muted: true, frames: 45 });
  // the bed starts exactly where the card goes in, so it starts the card's 1.5 s later; the row before it stays
  assert.deepEqual(edl.audio_graph.narration.map(r => r.start), [0, 5]);
  assert.equal(changes[0].at_seconds, 3.5);
  assert.deepEqual(changes[0].target.narration_shifted, [1]);
});

test('insert-span refuses a span id the cut already has, a clip with no in and out, an unknown span, and a part the person never asked for', t => {
  const at = folder(t), base = savedEdit(at);
  const refuses = (op, pattern) => assert.throws(() => applyEditOperations(base, [{ op: 'insert-span', why: 'w', ...op }]), pattern);
  refuses({ before: '01', id: '02', clip: { in: 0, out: 1 } }, /already names a span/);
  refuses({ before: '01', id: 'hook', clip: { in: 1 } }, /needs in and out/);
  refuses({ before: '01', id: 'hook', clip: { in: 2, out: 1 } }, /needs in and out/);
  refuses({ before: '09', id: 'hook', clip: { in: 0, out: 1 } }, /09/);
  refuses({ before: '01', id: 'Hook Span', clip: { in: 0, out: 1 } }, /must name the new span/);
  const ops = [{ op: 'insert-span', before: '01', id: 'hook', clip: { in: 6, out: 8 }, why: 'w', cites: [cite] }];
  const { changes } = applyEditOperations(base, ops);
  const notAsked = { ...ROW, parts: ['span 01'] };
  assert.throws(() => refuseWhatThePersonDidNotAsk({ person: 'the-person', rows: [notAsked] }, ops, changes), /span new/);
});
