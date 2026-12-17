// Replays of the Dec 17 2026 burst on the Mac. At 11:51:43 AM CST a pass read 1.42 per core and a run's cost of 0.0059 per core
// (read from the live process trees of 14 runs), and so admitted all 66 planned starts. Those runs and the short-lived programs
// each of their tool calls started took the 1-minute load to 420 on 18 cores by 12:02 PM CST, about 0.21 per core a run. Then a
// place move restarted the taker and every run going ended with it (launchd ends the taker's whole process group).
// What holds now:
//   - a run's cost is learned from the load itself (footprintAfter), so it counts everything a run makes the computer do;
//   - the plan admits one run at a time and counts too every run started too recently for the load to show it;
//   - a run is spawned in its own process group, so a taker restart leaves it going and the next taker keeps it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { footprintAfter, measureRunMemory, oneMoreFits, plan, recoverOwnedRuns, runsTheLoadDoesNotShowYet, startMark, startedRecords } from '../harness/take-open-work.mjs';
import settingsFile from '../harness/take-open-work.json' with { type: 'json' };

const NOW = '2026-12-17T17:51:43.660Z';
const ME = 'ai:take-open-work-server';
const GB = 1024 ** 3, MB = 1024 ** 2;
const RULES = settingsFile.footprint;
const LIMITS = { ...settingsFile.headroom, least_free_memory_bytes: 0 };
const settings = { ...settingsFile, headroom: LIMITS, use_ai: 'claude', working_folder: '/work', triage: undefined, work_mcp: undefined };
// The pass of 11:51:43 AM CST: 1.42 per core, 44.8 GB free, memory pressure normal.
const MEASURED = { load_per_core: 1.42, free_memory_bytes: 44.8 * GB, memory_pressure: 1 };
const step = n => ({ handoff_id: `record:calendar-task:step-${String(n).padStart(3, '0')}:find-every-place`, task: true, state: 'open', status: 'To do',
  assignees: [ME], priority: 2, sent_at: NOW, sent_by: 'ai:giver', input: {}, title: `find every place ${n}`, description: 'find every place',
  asks: { do: 'find every place', submit: { type: 'object' }, checks: [] }, handed_at: NOW, hold_until: null });
const planned66 = Array.from({ length: 66 }, (_, n) => step(n));
const base = { agents: [], settings, started: new Map(), headroom: MEASURED, chats: new Map(), agent_id: ME, computer: 'server', now: NOW, open: planned66 };
// What fits, worked out apart from plan: each run admitted adds its cost, until one more would reach most_load_per_core.
const fits = (load, cost) => { let count = 0; while (oneMoreFits({ load_per_core: load + cost * count, free_memory_bytes: Infinity }, { load_per_core: cost, memory_bytes: 0 }, LIMITS)) count += 1; return count; };

test('a burst of 66 planned starts admits only what the learned cost of a run leaves room for', () => {
  const learned = { load_per_core: 0.21, memory_bytes: 670 * MB };
  const { start, left } = plan({ ...base, footprint: learned });
  assert.equal(start.length, fits(1.42, 0.21));
  assert.equal(start.length, 14, '1.42 + 14 runs at 0.21 stays under 4.5 per core; a 15th would not');
  assert.equal(left['the computer has no headroom for one more run now'], 66 - 14);
  // The cost read from live process trees admitted every one of them: the burst itself.
  assert.equal(plan({ ...base, footprint: { load_per_core: 0.0059, memory_bytes: 670 * MB } }).start.length, 66);
});

test('the runs the load does not show yet are counted, so the next pass a minute later does not admit the same room again', () => {
  const learned = { load_per_core: 0.21, memory_bytes: 670 * MB };
  const now = Date.parse(NOW) + 60_000;
  // The 14 started a minute ago; the 1-minute load has barely moved.
  const going = Array.from({ length: 14 }, (_, n) => ({ handoff_id: `going-${n}`, mode: 'claim', taken_at: NOW, started_at: NOW }));
  const unseen = runsTheLoadDoesNotShowYet(going, RULES.settle_seconds, now);
  assert.equal(unseen, 14);
  assert.equal(plan({ ...base, footprint: learned, unseen, open: planned66.slice(14) }).start.length, 0);
  // Once settled they are in the measured load itself and no longer counted twice.
  assert.equal(runsTheLoadDoesNotShowYet(going, RULES.settle_seconds, Date.parse(NOW) + RULES.settle_seconds * 1000), 0);
  assert.equal(runsTheLoadDoesNotShowYet([{ ...going[0], ended_at: NOW }], RULES.settle_seconds, now), 0, 'an ended run counts nothing');
});

test('the cost of a run is the percentile of the rise of the load per run started, from settled start marks only', () => {
  const at = Date.parse(NOW);
  // The burst: 66 started at 1.42 per core; settle_seconds later the load read 15.3 per core.
  let kept = startMark({}, { measured: MEASURED, runs: 66, now: at });
  const early = footprintAfter({ kept, measured: { load_per_core: 9 }, memory: 670 * MB, now: at + 60_000, rules: RULES });
  assert.equal(early.footprint, null, 'a mark not yet settled gives no sample');
  assert.equal(early.kept.starts.length, 1, 'and is kept until it settles');
  const settled = footprintAfter({ kept, measured: { load_per_core: 15.3 }, memory: 670 * MB, now: at + RULES.settle_seconds * 1000, rules: RULES });
  assert.ok(Math.abs(settled.footprint.load_per_core - (15.3 - 1.42) / 66) < 1e-12, 'about 0.21 per core a run');
  assert.equal(settled.footprint.sample_count, 1);
  assert.equal(settled.kept.starts.length, 0, 'a sampled mark is not sampled again');
  // Every run started since a mark adds to the rise it sees: two marks of 10, the load rises 4 per core over both.
  kept = startMark(startMark({}, { measured: { load_per_core: 1 }, runs: 10, now: at }), { measured: { load_per_core: 3 }, runs: 10, now: at + 60_000 });
  const both = footprintAfter({ kept, measured: { load_per_core: 5 }, memory: 1, now: at + 60_000 + RULES.settle_seconds * 1000, rules: RULES });
  assert.deepEqual(both.kept.samples.map(sample => [sample.rise_per_run, sample.runs]), [[4 / 20, 20], [2 / 10, 10]]);
  // The percentile of the kept samples: of ten, the p90 is the ninth smallest; a fall in the load is never a negative cost.
  const samples = [0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07, 0.08, 0.3, 0.9].map(rise_per_run => ({ rise_per_run, runs: 1, at: NOW }));
  assert.equal(footprintAfter({ kept: { samples, memory_bytes: 1 }, measured: { load_per_core: 0 }, memory: null, now: at, rules: RULES }).footprint.load_per_core, 0.3);
  const fall = footprintAfter({ kept: startMark({}, { measured: { load_per_core: 4 }, runs: 2, now: at }), measured: { load_per_core: 1 }, memory: 1, now: at + RULES.settle_seconds * 1000, rules: RULES });
  assert.equal(fall.footprint.load_per_core, 0);
  // Only the last most_samples are kept.
  const many = Array.from({ length: RULES.most_samples + 7 }, (_, n) => ({ rise_per_run: n, runs: 1, at: NOW }));
  assert.equal(footprintAfter({ kept: { samples: many, memory_bytes: 1 }, measured: { load_per_core: 0 }, memory: null, now: at, rules: RULES }).kept.samples.length, RULES.most_samples);
});

test('a cost kept the old way (read from live process trees, no samples) is not used: a pass starts one run to learn it', () => {
  const old = { memory_bytes: 670763300.57, load_per_core: 0.00594047619047619, runs: 14, at: '2026-12-17T16:57:29.437Z' };
  const learned = footprintAfter({ kept: old, measured: MEASURED, memory: null, now: Date.parse(NOW), rules: RULES });
  assert.equal(learned.footprint, null);
  const { start, left } = plan({ ...base, footprint: learned.footprint });
  assert.equal(start.length, 1);
  assert.equal(left['no run is measured on this computer yet, so one starts and the next pass measures it'], 65);
});

test('a run\'s memory is the mean of each running run with every descendant, from one ps table; none running is null', () => {
  const table = () => ['100 1 409600', '101 100 81920', '102 101 40960', '200 1 204800', '300 1 999999'].join('\n');
  assert.equal(measureRunMemory([100, 200], { table }), ((400 + 80 + 40) * MB + 200 * MB) / 2);
  assert.equal(measureRunMemory([], { table }), null);
  assert.equal(measureRunMemory([undefined, 999], { table }), null);
});

test('a run outlives its taker\'s process group ending, and the next taker keeps it instead of releasing it as lost', async t => {
  const folder = tempFolder(join(tmpdir(), 'adopted-run-'));
  const harness = new URL('../harness/take-open-work.mjs', import.meta.url).href;
  // A stand-in taker in its own process group, as launchd runs it: it starts one run through spawnAfterReceipt and says its pid.
  const taker = spawn(process.execPath, ['--input-type=module', '-e', `import { spawnAfterReceipt } from ${JSON.stringify(harness)};
    const run = spawnAfterReceipt('/bin/sleep', ['30'], { stdio: ['ignore', 'ignore', 'ignore'] }, () => {});
    process.stdout.write(String(run.pid) + '\\n'); setInterval(() => {}, 1000);`], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const runPid = Number(await new Promise(resolve => taker.stdout.once('data', chunk => resolve(String(chunk).trim()))));
  t.after(() => { try { process.kill(runPid, 'SIGKILL'); } catch {} try { process.kill(-taker.pid, 'SIGKILL'); } catch {} rmSync(folder, { recursive: true, force: true }); });
  // launchd restarting the taker ends its whole process group.
  process.kill(-taker.pid, 'SIGTERM');
  await new Promise(resolve => taker.once('exit', resolve));
  await wait(100);
  assert.doesNotThrow(() => process.kill(runPid, 0), 'the run is still going after its taker\'s group ended');
  // The next taker finds the run's record with a live pid: it is kept, not marked lost, and nothing is released.
  const ID = 'record:calendar-task:step-adopted:find-every-place';
  const records = startedRecords(folder);
  records.claim({ handoff_id: ID, mode: 'claim', source_id: null, agent_id: ME, started_at: NOW, attempt: 1, request_key: 'fixture-key' });
  records.update(ID, { pid: runPid, taken_at: NOW });
  const calls = [];
  await recoverOwnedRuns({ settings: { ...settings, state_folder: folder }, call: Object.assign(async path => { calls.push(path); return { handoff: null }; }, { tasks: true }),
    log: () => {}, now: () => new Date(NOW) });
  const record = JSON.parse(readFileSync(join(folder, 'started', `${encodeURIComponent(ID)}.json`), 'utf8'));
  assert.equal(record.lost, undefined);
  assert.equal(record.ended_at, undefined);
  assert.equal(calls.includes('/handoffs/release'), false);
});
