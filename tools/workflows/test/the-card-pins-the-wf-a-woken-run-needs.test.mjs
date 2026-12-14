// The wf a run the engine wakes runs is the one tool:run-a-workflow's card pins (invoke.programs.wf.fetch), fetched for the
// computer's system, never the wf placed beside the engine. Dec 9 2026, 4:44 AM CST: the mover took Elestio to a commit whose card
// pinned wf 0123d2f, older than the wf that records a woken run's work place and tool pins (trillion-x PRs 68 and 71, in 1d7cf5c),
// and every run after it left wf_runs.workshop_tree empty while the row of the computer still named 1d7cf5c (T18-12, 21 hours).
// A pin that says one thing for one system and another for the next, or that is older than the wf that holds the recorder, is
// refused here before it reaches a computer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const card = JSON.parse(readFileSync(resolve(here, '..', 'what-this-tool-does-and-how-to-run-it.json'), 'utf8'));
const run = card.records.map(record => record.payload).find(payload => payload?.id === 'tool:run-a-workflow');
const wf = run.invoke.programs.wf;
const pinned = JSON.parse(readFileSync(resolve(here, '..', '..', '..', 'pinned-files.json'), 'utf8'));
const SYSTEMS = ['linux-x86_64', 'macos-aarch64'];
// The wf commit that records a woken run's work place and tool pins in its wf_runs row (trillion-x PR 71, whose merge holds PR 68).
const RECORDS_A_WOKEN_RUN_FROM = '1d7cf5cea6ee7e3ce7c44430e948b7c007d4b741';

test('the card asks the engine to hand a woken run the Workshop tree and the installed store', () => {
  assert.deepEqual(run.invoke.source_tree, { env: 'WF_WORKSHOP_PLACE' });
  assert.deepEqual(run.invoke.installed_store, { env: 'WF_INSTALLED_ARTEFACTS' });
});

// A program step starts Node inside wf's container. The shared-pin owner injects only the first invoked program (wf),
// so Node must be an explicit companion. Otherwise a machine's PATH can select a Node whose shared library is outside the
// declared runtime, as the Mac's Homebrew Node did before any step code ran on Dec 12 2026.
test('a woken workflow declares the shared pinned Node runtime its program steps start', () => {
  assert.deepEqual(run.invoke.programs.node, pinned.programs.node,
    'declare the canonical Node companion so the engine prepares its binary, runtime closure and PATH before starting wf');
});

// Python program steps also start inside wf's container. An undeclared interpreter can select the Apple xcrun stub
// before the step runs. Use the same canonical Python declaration as its standalone tools, including the selected
// archive's runtime layout; the existing program owner prepares the companion and its PATH without another grant.
test('a woken workflow declares the shared pinned Python runtime its program steps start', () => {
  assert.deepEqual(run.invoke.programs.python3, pinned.programs.python3,
    'declare the canonical Python companion so the engine prepares its selected archive, runtime closure and PATH before starting wf');
});

test('each system the engine is released for has one pinned wf, and every system pins the same wf commit', () => {
  const pinned = SYSTEMS.map(system => ({ system, ...wf.fetch[system] }));
  for (const pin of pinned) {
    assert.match(pin.version, /^0\.1\.0-main-[0-9a-f]{7}$/, `${pin.system} names the commit its wf was built from`);
    assert.match(pin.blake3, /^[0-9a-f]{64}$/, `${pin.system} pins the BLAKE3 of the file`);
    assert.equal(pin.executable, 'wf');
    for (const address of [pin.url, pin.checked_against]) assert.match(address, /^https:\/\/[^/]+\//, `${pin.system} names its addresses over https`);
  }
  assert.equal(new Set(pinned.map(pin => pin.version)).size, 1, 'one wf commit for every system: a woken run behaves the same on each');
});

// The wf commit where a program step that names its computer (config.computer) waits for that computer, and one this computer
// lacks fails by name (trillion-x PR 104). Dec 11 2026: Elestio's row moved to 4d8c4f6 while this card still pinned 1d7cf5c, and a
// run the engine wakes uses the card's wf, so carry-kept-rows-to-their-schema's pinned step failed on Elestio at 8:54 PM CST in the
// old words "only a tool step or a door operation is sent to another computer".
const PROGRAM_STEPS_WAIT_FOR_THEIR_COMPUTER_FROM = '4d8c4f6ad8f4c075b3a61865453284f2bfc6aa4c';
// The wf commit where an answer told back with `withdrawn` (its step's task settled as Not needed) ends the run cancelled
// (trillion-x PR 107). Dec 12 2026: 212 correction runs stayed paused on Elestio after their step tasks were marked Not needed.
const A_WITHDRAWN_STEP_ENDS_ITS_RUN_FROM = '7ef75b88e3593d7a60267534adbda56ee4532f97';
// The wf commit where a part workflow starts only inside a run of its parent, woken runs included (trillion-x PR 109). Dec 12
// 2026: the gate was on the Mac's wf, while Elestio's woken runs used the card's 7ef75b8 and still started a part on its own.
const A_PART_STARTS_ONLY_INSIDE_ITS_PARENT_FROM = '37109e1d9b9e15a952671c373ef948baf3f1e356';
// Each commit the pinned wf must hold, and what a run it wakes loses without it.
const THE_PINNED_WF_HOLDS = [
  [RECORDS_A_WOKEN_RUN_FROM, 'a run it wakes would leave wf_runs.workshop_tree empty'],
  [PROGRAM_STEPS_WAIT_FOR_THEIR_COMPUTER_FROM, 'a program step that names its computer would be refused instead of waiting for it'],
  [A_WITHDRAWN_STEP_ENDS_ITS_RUN_FROM, 'a run whose waiting step was withdrawn would fail or stay paused instead of ending cancelled'],
  [A_PART_STARTS_ONLY_INSIDE_ITS_PARENT_FROM, 'a woken run could start a part workflow on its own, outside a run of its parent'],
];

test('the pinned wf holds every commit a woken run needs', { skip: !process.env.WF_SOURCE_CHECKOUT || !existsSync(process.env.WF_SOURCE_CHECKOUT) }, () => {
  const commit = wf.fetch[SYSTEMS[0]].version.split('-').at(-1);
  for (const [needed, without] of THE_PINNED_WF_HOLDS) {
    const holds = () => { try { execFileSync('git', ['-C', process.env.WF_SOURCE_CHECKOUT, 'merge-base', '--is-ancestor', needed, commit], { stdio: 'ignore' }); return true; } catch { return false; } };
    assert.ok(holds(), `wf ${commit} does not hold ${needed.slice(0, 7)}: ${without}`);
  }
});
