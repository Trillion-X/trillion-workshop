// The corrections before a look are fitted once per recording, for all recordings at once, and each span's measure through its
// recording's fit runs at once too. A kept fit (known_before, by the fitting span's shot_match.before_key and the times it was
// fitted on) is not searched again, and its spans' measures are read from it: the same offsets, move and measure after it, no frame.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matchShots } from '../do-work/match-shots.mjs';

test('fits before a look run once per recording, at once, and a kept fit and its spans are read, not measured', { timeout: 600_000 }, async () => {
  const made = tempFolder(join(tmpdir(), 'before-kept-'));
  try {
    const clip = (name, brightness) => {
      const file = join(made, `${name}.mp4`);
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=64x36:rate=24:duration=2,eq=brightness=${brightness}:contrast=0.5`,
        '-pix_fmt', 'yuv420p', file]);
      return file;
    };
    const sources = [clip('a', 0.25), clip('b', 0.2), clip('c', 0.3)];
    // recording 0 has two spans: one fit for both
    const spans = [[0, 0, 1], [0, 1, 2], [1, 0, 2], [2, 0, 2]];
    const edl = { encode: { width: 64, height: 36, fps: '24/1' }, spine: { segments: spans.map(([k, a, b], n) => {
      const key = `1f:${k}|${a.toFixed(3)}+${(b - a).toFixed(3)}`;
      return { id: `log${n}`, kind: 'clip', source: sources[k], in: a, out: b, grade: 'eq=contrast=1.6', shot_match: { group: 'cut', key, before_key: key } };
    }) } };
    const rules = { samples: 2, target: { median_L: 50 }, tolerance: { median_L: 6 } };
    const first = await matchShots(edl, join(made, 'first'), rules);
    const keys = Object.keys(first.measured_before);
    assert.equal(keys.length, 3, 'one fresh fit per recording is given back to keep');
    assert.ok(keys.every((k) => /^1f:\d\|[\d.+]+@[\d.,]+$/.test(k)), 'a fit is keyed by its span and the times it was fitted on');
    assert.equal(first.moves.log1.before_look.fitted_with, 'log0', 'the second span of a recording takes its fit');
    const steps = readFileSync(join(made, 'first', 'stages.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(steps.filter((s) => /^before_look log\d$/.test(s.stage)).length, 3, 'each recording searched once');
    assert.ok(steps.some((s) => s.stage === 'before_look 3 recordings at once (0 kept)'));
    assert.ok(steps.some((s) => s.stage === 'through_fit 4 spans at once (0 kept)'));
    const kept = JSON.parse(JSON.stringify(first.measured_before));
    const fitOf0 = kept[keys.find((k) => k.startsWith('1f:0|'))];
    assert.equal(Object.keys(fitOf0.spans).length, 2, 'both spans of the recording are kept with its fit');
    for (const n of [0, 1, 2, 3]) {
      if (first.moves[`log${n}`].move.identity === true) continue;
      const own = Object.values(kept).flatMap((f) => Object.entries(f.spans)).find(([bk]) => bk === edl.spine.segments[n].shot_match.before_key);
      assert.ok(own?.[1].after, `the measure after log${n}'s move is kept with its fit`);
    }
    const again = await matchShots(edl, join(made, 'again'), { ...rules, known: first.measured_stats, known_before: kept });
    for (const id of ['log0', 'log1', 'log2', 'log3']) {
      assert.deepEqual(again.moves[id].before_look.offsets, first.moves[id].before_look.offsets);
      assert.deepEqual(again.moves[id].before_look.measured, first.moves[id].before_look.measured);
      assert.deepEqual(again.moves[id].move, first.moves[id].move);
      assert.deepEqual({ ...again.moves[id].after, by: null }, { ...first.moves[id].after, by: null });
      assert.equal(again.moves[id].before_look.kept, true);
      if (again.moves[id].move.identity !== true) assert.equal(again.moves[id].after.by, 'measured (kept)');
    }
    const lutText = (out, id) => readFileSync(out.spine.segments.find((s) => s.id === id).grade.match(/lut3d=file='?([^',]+before-look\.cube)/)[1], 'utf8');
    for (const id of ['log0', 'log2', 'log3']) assert.equal(lutText(again, id), lutText(first, id), 'a kept fit writes the same cube');
    const againSteps = readFileSync(join(made, 'again', 'stages.jsonl'), 'utf8');
    assert.ok(!/before_look log|through_fit/.test(againSteps), 'nothing searched or measured again');
    assert.deepEqual(again.measured_before, {}, 'nothing new to keep');
    // a fit kept under another key (another target row, other spans) is not read
    const other = await matchShots(edl, join(made, 'other'), { ...rules, known_before: { [`elsewhere${keys[0].slice(4)}`]: kept[keys[0]] } });
    assert.equal(Object.keys(other.measured_before).length, 3);
  } finally {
    rmSync(made, { recursive: true, force: true });
  }
});
