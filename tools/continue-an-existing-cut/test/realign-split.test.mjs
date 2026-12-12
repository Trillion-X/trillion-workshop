import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyEditOperations, continueByOperations, identityOfFile } from '../do-work/prepare-revision.mjs';
import { renderEdl } from '../../media-composition/do-work/render-an-edit.mjs';

const ALIGN = { at: 'contact', search: [4, 6], pose: { python: 'python3', checkpoint: '/fixture/pose.pt' } };
function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'realign-existing-split-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const paths = Object.fromEntries(['anchor', 'cell', 'replacement', 'voice'].map(name => {
    const path = join(folder, name + '.mp4'); writeFileSync(path, `fixture bytes: ${name}`); return [name, path];
  }));
  const base = { encode: { width: 160, height: 160, fps: '30/1' },
    spine: { segments: [{ id: 'comparison', kind: 'split', layout: 'v', frames: 120, duration: 4, speed: 0.5, muted: true, weights: [1, 1],
      sources: [{ source: paths.anchor, in: 2, out: 4, crop: { x: 0, y: 0, w: 160, h: 80 }, label: { text: 'anchor' } },
        { source: paths.cell, in: 1, out: 3, identity: identityOfFile(paths.cell), crop: { x: 0, y: 0, w: 160, h: 80 }, grade: 'eq=brightness=0.02', flip: 'h', label: { text: 'cell' } }],
      alignment: { at: 'contact', output_frame: 12, by: { fixture: 'old reading' } } },
    { id: 'following', kind: 'clip', source: paths.anchor, in: 0, out: 1, frames: 30 }] },
    audio_graph: { narration: [{ artifact: paths.voice, start: 0, in: 0, out: 4, name: 'fixture tone' }] },
    video_overlays: [{ source_path: paths.cell, start: 0.2, end: 0.6 }], safe_zone: { fixture: true } };
  const op = { op: 'realign-split', why: 'Align the two fixture movements at measured contact.', span: 'comparison', cell: 1, against: 0, align: structuredClone(ALIGN) };
  const reads = [];
  const measured = (options, label) => {
    reads.push({ options, label });
    return { contact_s: options.video === paths.anchor ? 3 : 5, fps: 30, length_s: 10, by: { program: 'fixture measured contact' } };
  };
  return { folder, paths, base, op, reads, measured };
}
const apply = f => applyEditOperations(f.base, [f.op], { measureContact: f.measured });

test('realign-split keeps uniform half speed, the full timeline, the other cells and every spatial/audio decision', t => {
  const f = fixture(t), prior = structuredClone(f.base), { edl, changes, carried_over } = apply(f);
  const before = f.base.spine.segments[0], after = edl.spine.segments[0];
  assert.deepEqual(f.base, prior);
  assert.deepEqual(after.sources[0], before.sources[0]);
  assert.deepEqual(after.sources[1], { ...before.sources[1], in: 4, out: 6 });
  assert.deepEqual({ ...after, sources: before.sources, alignment: before.alignment }, before);
  assert.deepEqual(edl.spine.segments[1], prior.spine.segments[1]);
  assert.deepEqual(edl.audio_graph, prior.audio_graph);
  assert.deepEqual(edl.video_overlays, prior.video_overlays);
  assert.deepEqual(edl.safe_zone, prior.safe_zone);
  assert.equal(changes[0].aligned.output_frame, 60);
  assert.equal(changes[0].aligned.cell.output_frame, 60);
  assert.equal(changes[0].aligned.difference_frames, 0);
  assert.deepEqual(changes[0].target, { span: 'comparison' });
  assert.deepEqual(f.reads.map(x => [x.options.video, x.options.from, x.options.to, x.options.crop]),
    [[f.paths.anchor, 2, 4, before.sources[0].crop], [f.paths.cell, 4, 6, before.sources[1].crop]]);
  assert.ok(carried_over);
});

test('realign-split uses the output and source frame grids at normal and rational frame rates', t => {
  for (const rate of [30, 30000 / 1001]) {
    const f = fixture(t), span = f.base.spine.segments[0];
    f.base.encode.fps = rate === 30 ? 30 : '30000/1001';
    span.speed = 1; span.frames = 60; span.duration = 60 / rate;
    for (const cell of span.sources) { cell.in = Math.round(cell.in * rate) / rate; cell.out = cell.in + span.duration; }
    const measured = f.measured;
    f.measured = (args, label) => ({ ...measured(args, label), fps: rate });
    const { edl } = apply(f), after = edl.spine.segments[0];
    assert.equal(after.speed, 1);
    assert.equal(after.frames, 60);
    assert.equal(Math.round((after.sources[1].out - after.sources[1].in) * rate), 60);
    assert.ok(after.alignment.difference_frames <= 1);
    assert.ok(Math.abs(after.sources[1].in * rate - Math.round(after.sources[1].in * rate)) < 0.00002);
  }
});

test('realign-split resolves existing relative sources through the edit reader and pins an optional replacement', t => {
  const f = fixture(t), span = f.base.spine.segments[0];
  span.sources[0].source = 'assets/anchor.mp4'; span.sources[1].source = 'assets/cell.mp4';
  f.op.source = f.paths.replacement; f.op.identity = identityOfFile(f.paths.replacement);
  const resolved = [], answer = applyEditOperations(f.base, [f.op], { measureContact: f.measured, resolveFile: path => {
    resolved.push(path); return path === 'assets/anchor.mp4' ? f.paths.anchor : f.paths.cell;
  } });
  assert.deepEqual(resolved, ['assets/anchor.mp4']);
  assert.equal(answer.edl.spine.segments[0].sources[0].source, 'assets/anchor.mp4');
  assert.deepEqual(answer.edl.spine.segments[0].sources[1], { ...span.sources[1], source: f.paths.replacement, identity: f.op.identity, in: 4, out: 6 });
  f.op.identity = identityOfFile(f.paths.cell);
  assert.throws(() => apply(f), /not the bytes|identity|changed/);
});

test('realign-split refuses malformed targets and unsupported temporal inputs before measuring', t => {
  const cases = [
    [f => { f.op.cell = 2; }, /cell must be the index/],
    [f => { f.op.against = 1; }, /different split cells/],
    [f => { f.base.spine.segments[0].kind = 'clip'; }, /existing split/],
    [f => { delete f.base.encode.fps; }, /encode.fps/],
    [f => { f.base.spine.segments[0].speed = 0; }, /uniform speed/],
    [f => { f.base.spine.segments[0].still = { duration: 4 }; }, /held or ramped/],
    [f => { f.base.spine.segments[0].sources[0].speed_ramp = [{ t: 0, speed: 0.5 }]; }, /held or ramped/],
    [f => { f.base.spine.segments[0].sources[0].out = 3; }, /does not play.*120 frames/],
    [f => { f.op.in = 3; }, /unsupported fields/],
    [f => { f.op.identity = identityOfFile(f.paths.cell); }, /identity goes with source/],
    [f => { f.op.align.at = 'typed-start'; }, /at must be "contact"/],
  ];
  for (const [change, error] of cases) {
    const f = fixture(t); change(f); assert.throws(() => apply(f), error); assert.equal(f.reads.length, 0);
  }
});

test('realign-split refuses absent or out-of-range contact measurements and source-frame rates', t => {
  for (const [change, error] of [
    [r => ({ ...r, contact_s: NaN }), /inside its measured source window/],
    [r => ({ ...r, contact_s: 7 }), /inside its measured source window/],
    [r => ({ ...r, length_s: null }), /not known to fit/],
    [r => ({ ...r, length_s: 5.5 }), /not known to fit/],
    [r => ({ ...r, fps: 0 }), /frame rate/],
  ]) {
    const f = fixture(t), measure = f.measured;
    f.measured = (args, label) => args.video === f.paths.cell ? change(measure(args, label)) : measure(args, label);
    assert.throws(() => apply(f), error);
  }
});

test('realign-split refuses source exhaustion and an unachievable source-grid alignment instead of changing length or speed', t => {
  const before = fixture(t); before.op.align.search = [0, 1];
  const original = before.measured;
  before.measured = (args, label) => args.video === before.paths.cell ? { ...original(args, label), contact_s: 0.2 } : original(args, label);
  assert.throws(() => apply(before), /outside its.*file/);
  const after = fixture(t); after.op.align.search = [8, 10];
  const originalAfter = after.measured;
  after.measured = (args, label) => args.video === after.paths.cell ? { ...originalAfter(args, label), contact_s: 9.8 } : originalAfter(args, label);
  assert.throws(() => apply(after), /outside its.*file/);
  const grid = fixture(t), span = grid.base.spine.segments[0]; span.speed = 0.25;
  for (const cell of span.sources) cell.out = cell.in + 1;
  grid.measured = args => ({ contact_s: args.video === grid.paths.anchor ? 2.5 : 5.12, fps: 1, length_s: 10, by: { fixture: true } });
  assert.throws(() => apply(grid), /source-frame grid.*keeps its speed/);
});

test('realign-split refuses an already aligned cell without mutating the input', t => {
  const f = fixture(t), before = structuredClone(f.base); f.op.align.search = [1, 3];
  f.measured = args => ({ contact_s: args.video === f.paths.anchor ? 3 : 2, fps: 30, length_s: 10, by: { fixture: true } });
  assert.throws(() => apply(f), /already aligned/);
  assert.deepEqual(f.base, before);
});

test('realign-split refuses an existing half-source-frame seek that can change actual rendered duration', t => {
  const f = fixture(t), before = structuredClone(f.base), cell = f.base.spine.segments[0].sources[1];
  cell.in += 1 / 60; cell.out += 1 / 60;
  assert.throws(() => apply(f), /off-grid seek can change the rendered frame count/);
  assert.deepEqual(f.base.spine.segments[0].sources[0], before.spine.segments[0].sources[0]);
});

function operations(f, extra = {}) {
  const baseFile = join(f.folder, 'base.json'), operationsFile = join(f.folder, 'operations.json');
  writeFileSync(baseFile, JSON.stringify(f.base));
  const part = 'span comparison';
  const value = { version: 1, piece: 'synthetic-split-fixture', kind: 'Video', base: { edl: baseFile, edl_identity: identityOfFile(baseFile) },
    said: { person: 'fixture-owner', rows: [{ id: 'fixture-only-request', by: 'fixture-owner', words: 'Align these two synthetic movements.', parts: [part] }] },
    ops: [{ ...f.op, cites: [{ row: 'fixture-only-request', words: 'Align these two synthetic movements.' }] }], ...extra };
  writeFileSync(operationsFile, JSON.stringify(value));
  return { value, operationsFile, out: join(f.folder, 'new-revision') };
}

test('realign-split works through the existing dry-run and apply routes with unchanged approval and provenance guards', t => {
  const f = fixture(t), args = operations(f);
  const dry = continueByOperations({ ...args, dryRun: true, measureContact: f.measured });
  assert.equal(dry.status, 'dry_run'); assert.equal(dry.written, false); assert.equal(existsSync(args.out), false);
  const applied = continueByOperations({ ...args, measureContact: f.measured, heldInFiles: () => true });
  assert.equal(applied.status, 'edit_written'); assert.equal(applied.approved, false);
  const saved = JSON.parse(readFileSync(join(args.out, 'edit.json'), 'utf8'));
  assert.equal(saved.spine.segments[0].sources[1].in, 4);
  assert.equal(saved.spine.segments[0].speed, 0.5);
  assert.deepEqual(saved.audio_graph, f.base.audio_graph);
  assert.equal(JSON.parse(readFileSync(join(args.out, 'operations-applied.json'), 'utf8')).asked[0].part, 'span comparison');
});

test('a failed check can re-align an unapproved fixture but cannot unlock an approved split or leave output on refusal', t => {
  for (const approved of [[], ['span comparison']]) {
    const f = fixture(t), args = operations(f, { approved: { parts: approved },
      checks: [{ id: 'fixture-failed-sync', verdict: 'FAIL', parts: ['span comparison'] }], ops: [{ ...f.op, cites: [{ check: 'fixture-failed-sync' }] }] });
    const run = () => continueByOperations({ ...args, measureContact: f.measured, heldInFiles: () => true });
    if (approved.length) { assert.throws(run, /approved|person/); assert.equal(existsSync(args.out), false); }
    else assert.equal(run().status, 'edit_written');
  }
});

test('a stale edit pin and a failed contact reader create no revision output', t => {
  const stale = fixture(t), staleArgs = operations(stale); writeFileSync(staleArgs.value.base.edl, '{}');
  assert.throws(() => continueByOperations({ ...staleArgs, measureContact: stale.measured }), /prior edit changed/);
  assert.equal(existsSync(staleArgs.out), false);
  const failed = fixture(t), failedArgs = operations(failed);
  assert.throws(() => continueByOperations({ ...failedArgs, measureContact: () => { throw new Error('fixture contact reader failed'); } }), /contact reader failed/);
  assert.equal(existsSync(failedArgs.out), false);
});

test('an audible unmuted 1x split and an audible replacement are refused before contact measurement or revision output', t => {
  const f = fixture(t), makeClip = (name, audio) => {
    const file = join(f.folder, name + '.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=32x32:r=30:d=3',
      ...(audio ? ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3', '-c:a', 'aac'] : ['-an']),
      '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', file]);
    return file;
  };
  const silent = makeClip('silent-source', false), otherSilent = makeClip('other-silent-source', false), audible = makeClip('audible-source', true);
  const span = f.base.spine.segments[0]; span.speed = 1; span.frames = 60; span.duration = 2; delete span.muted;
  span.sources = [{ source: silent, in: 0, out: 2 }, { source: audible, in: 0, out: 2 }];
  f.op.align.search = [1, 2];
  let measured = 0;
  f.measured = args => { measured++; return { contact_s: args.video === silent ? 1 : 1.5, fps: 30, length_s: 3, by: { fixture: true } }; };
  const before = structuredClone(f.base), args = operations(f);
  assert.throws(() => continueByOperations({ ...args, measureContact: f.measured }), /unmuted 1x split plays this source's audio.*existing full content workflow/);
  assert.equal(measured, 0); assert.equal(existsSync(args.out), false); assert.deepEqual(f.base, before);
  span.sources[1].source = silent;
  f.op.source = audible; f.op.identity = identityOfFile(audible);
  assert.throws(() => apply(f), /unmuted 1x split plays this source's audio/);
  assert.equal(measured, 0);
  // A pre-existing explicit silence decision is respected, never introduced by the operation.
  for (const field of ['muted', 'silent_audio']) {
    span[field] = true;
    const after = apply(f).edl.spine.segments[0];
    assert.equal(after[field], true); assert.equal(after.sources[1].in, 0.5); assert.equal(after.speed, 1);
    delete span[field];
  }
  delete f.op.source; delete f.op.identity; span.sources[1].source = otherSilent;
  const quiet = apply(f).edl.spine.segments[0];
  assert.equal(quiet.sources[1].in, 0.5); assert.equal(quiet.muted, undefined); assert.equal(quiet.silent_audio, undefined);
});

test('an unmuted 1x cell with unreadable source audio is refused instead of assumed silent', t => {
  const f = fixture(t), span = f.base.spine.segments[0];
  span.speed = 1; span.frames = 60; span.duration = 2; delete span.muted;
  assert.throws(() => apply(f), /source audio could not be verified/);
  assert.equal(f.reads.length, 0);
});

test('the existing compositor renders a synthetic half-speed split with coincident observed contact frames and unchanged duration', { timeout: 60000 }, t => {
  const f = fixture(t), makeClip = (name, contact) => {
    const path = join(f.folder, name + '-pulse.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=160x80:r=30:d=3',
      '-vf', `drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='eq(n,${contact * 30})'`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '0', '-pix_fmt', 'yuv420p', '-threads', '1', path]);
    return path;
  };
  const anchor = makeClip('anchor', 1), cell = makeClip('cell', 1.5);
  const base = { encode: { width: 160, height: 160, fps: '30/1', crf: 18, preset: 'ultrafast', deterministic: true },
    spine: { segments: [{ id: 'comparison', kind: 'split', layout: 'v', frames: 60, duration: 2, speed: 0.5, muted: true,
      sources: [{ source: anchor, in: 0.5, out: 1.5 }, { source: cell, in: 0.8, out: 1.8 }] }] } };
  const op = { ...f.op, align: { ...ALIGN, search: [1, 2] } };
  // This fixture has a single white contact frame at a known source time. The real contact reader remains the production
  // dependency; this test separately observes the delivered frames, so it does not infer a successful render from edit JSON.
  const measureContact = args => ({ contact_s: args.video === anchor ? 1 : 1.5, fps: 30, length_s: 3, by: { program: 'synthetic white contact frame' } });
  const { edl, changes } = applyEditOperations(base, [op], { measureContact });
  const outputs = ['before', 'after'].map(name => join(f.folder, name + '.mp4'));
  const facts = [base, edl].map((edit, index) => {
    const workdir = join(f.folder, 'render-' + index); mkdirSync(workdir);
    const rendered = renderEdl(edit, outputs[index], { workdir });
    const bytes = execFileSync('ffmpeg', ['-v', 'error', '-i', outputs[index], '-an', '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { maxBuffer: 8 * 1024 * 1024 });
    const frameSize = 160 * 160, frames = bytes.length / frameSize, sums = [[], []];
    assert.ok(Number.isInteger(frames));
    for (let frame = 0; frame < frames; frame++) for (let half = 0; half < 2; half++) {
      let total = 0; const start = frame * frameSize + half * frameSize / 2;
      for (let pixel = start; pixel < start + frameSize / 2; pixel++) total += bytes[pixel];
      sums[half].push(total / (frameSize / 2));
    }
    const contacts = sums.map(values => values.indexOf(Math.max(...values)));
    return { ...rendered, frames, contacts, difference_frames: Math.abs(contacts[0] - contacts[1]), identity: identityOfFile(outputs[index]) };
  });
  assert.ok(facts[0].difference_frames > 5, 'the prior fixture must really show separated contact frames');
  assert.equal(facts[1].difference_frames, 0);
  assert.equal(facts[1].frames, facts[0].frames);
  assert.equal(facts[1].frames, 60);
  assert.equal(facts[1].duration_seconds, facts[0].duration_seconds);
  assert.equal(edl.spine.segments[0].speed, 0.5);
  assert.deepEqual(edl.spine.segments[0].sources[0], base.spine.segments[0].sources[0]);
  if (process.env.WS4_SPLIT_EVIDENCE) {
    const folder = process.env.WS4_SPLIT_EVIDENCE; mkdirSync(folder, { recursive: true });
    for (let index = 0; index < outputs.length; index++) copyFileSync(outputs[index], join(folder, index ? 'after.mp4' : 'before.mp4'));
    writeFileSync(join(folder, 'synthetic-render-proof.json'), JSON.stringify({ protocol: 'existing-split-realignment-fixture/1', production_verified: false,
      baseline: facts[0], corrected: facts[1], change: changes[0], contact_reader: 'injected synthetic source frame locations',
      render: 'actual existing media-composition renderEdl -> video-compose, software single-thread deterministic encode',
      measured_at: new Date().toISOString() }, null, 2) + '\n');
  }
});
