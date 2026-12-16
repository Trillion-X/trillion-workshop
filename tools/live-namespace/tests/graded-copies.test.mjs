// A recording's graded copy (make-proxies.mjs makeGradedCopy): its preview copy with a grade put on it once, kept by its own identity
// and recorded as graded-{grade} on the original, naming the copy it was made from, the grade and its tables; the stream serves it to
// `?for=preview&grade=GRADE` and serves the plain copy to any other grade. Made-up recordings and tables only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gradedResultKind, kindFor, needOf, proxies, streamServer } from '../do-work/files-stream.mjs';
import { gradeIdentity, gradeOf, gradedArgs, makeGradedCopy } from '../do-work/make-proxies.mjs';
import { released } from './released-callers.mjs';

const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const identityOf = bytes => '1f:' + createHash('sha256').update(bytes).digest('hex');
const hex = letter => '1f:' + letter.repeat(64);
const preview = kindFor(proxies.readers.preview);

function files(byIdentity, results) {
  const read = async (identity, offset, length) => {
    const bytes = byIdentity.get(identity);
    if (!bytes || offset + length > bytes.length) throw Object.assign(new Error('Files rejected the raw range'), { permanent: true });
    return { total: bytes.length, bytes: Buffer.from(bytes.subarray(offset, offset + length)) };
  };
  read.call = async (name, args) => {
    if (name === 'read_file_results') return { results: results.has(args.identity + ' ' + args.kind) ? [{ value: results.get(args.identity + ' ' + args.kind) }] : [] };
    if (name === 'record_file_results') { for (const one of args.results) results.set(one.identity + ' ' + one.kind, one.value); return { recorded: args.results.length }; }
    if (name === 'find_file') return { name: '/2026-12-04/C0221.MP4' };
    throw new Error('no ' + name);
  };
  return read;
}

test('a grade is its filter and each table it reads by identity; its identity does not depend on the order tables are given', () => {
  const filter = 'format=gbrp16le,lut3d=file=a.cube,lut3d=file=grade/b.cube,hue=s=1.1';
  const grade = gradeOf(filter, { 'grade/b.cube': hex('b'), 'a.cube': hex('a'), 'unused.cube': hex('c') });
  assert.deepEqual(grade.tables, { 'a.cube': hex('a'), 'grade/b.cube': hex('b') }, 'only the tables the filter reads');
  assert.equal(gradeIdentity(grade), gradeIdentity(gradeOf(filter, { 'a.cube': hex('a'), 'grade/b.cube': hex('b') })));
  assert.notEqual(gradeIdentity(grade), gradeIdentity(gradeOf(filter, { 'a.cube': hex('a'), 'grade/b.cube': hex('d') })), 'another table, another grade');
  assert.throws(() => gradeOf(filter, { 'a.cube': hex('a') }), /grade\/b.cube, which has no identity/);
  assert.throws(() => gradeOf('lut3d=file=../x.cube', { '../x.cube': hex('a') }), /not inside its folder/);
  assert.throws(() => gradeOf('lut3d=file=${LUT}', {}), /filled in at render time/);
  const args = gradedArgs('in.mp4', 'out.mp4', preview, 23.976, grade);
  const look = args[args.indexOf('-vf') + 1];
  assert.ok(look.includes(filter) && look.startsWith('setparams=colorspace=bt709,format=gbrp16le,'), look);
  assert.deepEqual([args[args.indexOf('-pix_fmt') + 1], args[args.indexOf('-g') + 1]], ['yuv420p10le', '24']);
  assert.deepEqual(needOf(new URLSearchParams(`for=preview&grade=${hex('e')}`)), { kind: '1080p-grade', grade: hex('e') });
  assert.deepEqual(needOf(new URLSearchParams('for=preview&grade=nonsense')), { kind: '1080p-grade' });
});

test('a graded copy is made once from the preview copy, recorded on the original with both identities, and served only for its grade',
  { skip: !ffmpeg && 'ffmpeg is not here', timeout: 120000 }, async () => {
    const folder = mkdtempSync(join(tmpdir(), 'graded-copies-'));
    released(['unnamed', 'make-proxies'], { folder });
    const file = join(folder, 'copy.mp4');
    const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=2', '-c:v', 'libx264',
      '-preset', 'ultrafast', '-pix_fmt', 'yuv420p10le', '-g', '24', file]);
    assert.equal(made.status, 0, String(made.stderr));
    const copy = readFileSync(file);
    // A table that turns every colour to its inverse, so the graded copy can be told from the copy.
    const table = Buffer.from(['LUT_3D_SIZE 2', ...[0, 1].flatMap(b => [0, 1].flatMap(g => [0, 1].map(r => `${1 - r} ${1 - g} ${1 - b}`)))].join('\n') + '\n');
    const original = Buffer.alloc(5000, 1);
    const [o, c, t] = [original, copy, table].map(identityOf);
    const results = new Map([[o + ' proxy-1080p-grade', { identity: c, height: 1080, fps: 24, group_seconds: preview.group_seconds, crf: preview.crf, preset: preview.preset, pix_fmt: preview.pix_fmt }]]);
    const bytes = new Map([[o, original], [c, copy], [t, table]]);
    const grade = gradeOf('format=gbrp16le,lut3d=file=looks/invert.cube', { 'looks/invert.cube': t });
    const id = gradeIdentity(grade);
    let kept = null;
    const keepFile = async path => { kept = readFileSync(path); bytes.set(identityOf(kept), kept); return { identity: identityOf(kept), name: '/2026-12-04/C0221.graded.mp4', bytes: kept.length }; };
    const answer = await makeGradedCopy({ identity: o, grade, read: files(bytes, results), folder, keepFile });
    const value = results.get(o + ' ' + gradedResultKind(id));
    assert.equal(value.identity, identityOf(kept));
    assert.equal(value.grade, id);
    assert.deepEqual(value.made_from, { original: o, copy: c, copy_kind: '1080p-grade' });
    assert.deepEqual(value.grade_tables, { 'looks/invert.cube': t });
    assert.ok(answer.read_bytes >= copy.length, 'the copy is read, not the original');
    // The grade is on it: the first frame's mean brightness is inverted against the copy's.
    const mean = path => Number(/YAVG=([\d.]+)/.exec(spawnSync('ffmpeg', ['-v', 'info', '-i', path, '-vf', 'format=yuv420p,signalstats,metadata=print', '-frames:v', '1', '-f', 'null', '-'], { encoding: 'utf8' }).stderr)?.[1]);
    const keptPath = join(folder, 'kept.mp4');
    writeFileSync(keptPath, kept);
    // In 8-bit limited range an inverted picture's mean and the picture's add up to about 16 + 235.
    assert.ok(Math.abs(mean(keptPath) + mean(file) - 251) < 20, `${mean(keptPath)} + ${mean(file)}`);
    // Made once: asked again, nothing is read.
    assert.equal((await makeGradedCopy({ identity: o, grade, read: files(bytes, results), folder, keepFile })).read_bytes, 0);
    // The stream serves the graded copy for its grade, and the plain copy for another grade or none.
    const { server, route } = streamServer({ identities: [o], read: files(bytes, results), waitSeconds: 5, proxy_folder: folder, backfill: () => {} });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port + route + o;
    try {
      const graded = await fetch(`${base}?for=preview&grade=${id}`);
      assert.equal(graded.headers.get('x-files-served'), `proxy-${gradedResultKind(id)} ${value.identity}`);
      assert.deepEqual(Buffer.from(await graded.arrayBuffer()), kept);
      const other = await fetch(`${base}?for=preview&grade=${hex('f')}`);
      assert.equal(other.headers.get('x-files-served'), `proxy-1080p-grade ${c}`);
      await other.arrayBuffer();
      const plain = await fetch(`${base}?for=preview`);
      assert.equal(plain.headers.get('x-files-served'), `proxy-1080p-grade ${c}`);
      await plain.arrayBuffer();
    } finally {
      server.closeAllConnections();
      server.close();
    }
    // No preview copy to grade: refused by name.
    await assert.rejects(makeGradedCopy({ identity: hex('9'), grade, read: files(bytes, results), folder, keepFile }), /has no 1080p-grade copy/);
  });
