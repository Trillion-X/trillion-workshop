// The helper part that gets open work done by the person's own AI (harness/take-open-work.mjs): the pure planner picks
// what to start now from the account's open work, the local started records keep a job from ever starting twice, and
// a chat's work goes back only to that chat when it is idle.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountCaller, actedFor, chatFileOfActor, chatOf, envOf, eachLine, findChats, limitResetAt, listOpenWork, readPage, plan, releaseHeld, resultFileOf, restUntil, runPass, startedRecords, tailOf, takerCard, takesUnassigned, hasHeadroom, measureHeadroom, unaskedStep, withComputerArgs, withWorkMcp, liveActorChats, takeOpenWorkPass } from '../harness/take-open-work.mjs';
import { runTriage } from '../harness/triage-open-work.mjs';
import settingsFile from '../harness/take-open-work.json' with { type: 'json' };
// Headroom always met, never met, and a measurement that meets any limit above no load.
const OPEN = { most_load_per_core: Infinity, least_free_memory_bytes: 0 };
const CLOSED = { most_load_per_core: 0, least_free_memory_bytes: 0 };
const MEASURED = { load_per_core: 0, free_memory_bytes: Infinity };

const NOW = '2026-09-30T10:00:00.000Z';
const settings = { ...settingsFile, headroom: OPEN, use_ai: 'claude', working_folder: '/work', triage: undefined, work_mcp: undefined };
const job = (id, extra = {}) => ({ handoff_id: id, state: 'open', status: 'open', to_agent: null, input: {}, handed_at: `2026-09-30T0${id.slice(-1)}:00:00.000Z`, hold_until: null, ...extra });
const base = { agents: [], settings, started: new Map(), headroom: MEASURED, chats: new Map(), agent_id: 'take-open-work-mac', computer: 'Mac', now: NOW };
// The programs this file's runs are started with are found here, so no test depends on what this computer has installed.
const located = name => `/fake/bin/${name}`;

test('work handed to nobody is claimed oldest first, one per pass while the computer has headroom, with the chosen AI command from DATA', () => {
  const { start, ready, left } = plan({ ...base, open: [job('h3'), job('h1'), job('h2')] });
  assert.deepEqual(ready.map(item => item.handoff_id), ['h1', 'h2', 'h3']);
  assert.deepEqual(start, ready.slice(0, 1), 'one run starts per pass');
  assert.equal(left['no run is measured on this computer yet, so one starts and the next pass measures it'], 2);
  const [first] = start;
  assert.equal(first.mode, 'claim');
  assert.equal(first.agent_id, 'take-open-work-mac');
  assert.equal(first.cwd, '/work');
  assert.deepEqual(first.command, ['claude', '-p', first.prompt, '--permission-mode', 'bypassPermissions']);
  assert.match(first.prompt, /take_work with agent_id "take-open-work-mac" and handoff_id "h1"/);
  assert.match(first.prompt, /finish_work with handoff_id "h1"/);
  // The AI that takes the work coordinates it through the Marketplace workflow, between taking and finishing.
  assert.match(first.prompt, /start_workflow with purpose "coordinate-work-with-cheapest-capable-agents", a request_key of "h1"/);
  assert.ok(first.prompt.indexOf('take_work') < first.prompt.indexOf('start_workflow') && first.prompt.indexOf('start_workflow') < first.prompt.indexOf('finish_work'));
});

test('the AI is whichever row use_ai names', () => {
  const { start } = plan({ ...base, settings: { ...settings, use_ai: 'codex' }, open: [job('h1')] });
  assert.equal(start[0].command[0], 'codex');
  assert.equal(start[0].command.at(-1), start[0].prompt);
  assert.throws(() => plan({ ...base, settings: { ...settings, use_ai: 'nobody' }, open: [job('h1')] }), /names no row/);
  assert.throws(() => plan({ ...base, settings: { ...settings, use_ai: undefined }, open: [job('h1')] }), /No AI is chosen on this computer yet/);
});

test('a run starts only while the measured load per core is below the limit and free memory at least the limit', () => {
  const limits = { most_load_per_core: 4.5, least_free_memory_bytes: 4 * 2 ** 30 };
  const at = (load_per_core, gib) => plan({ ...base, settings: { ...settings, headroom: limits }, headroom: { load_per_core, free_memory_bytes: gib * 2 ** 30 }, open: [job('h1'), job('h2')] });
  assert.deepEqual(at(1, 20).start.map(item => item.handoff_id), ['h1']);
  // 101 on 18 cores (5.6 per core, measured 1:30 AM CST Dec 2 2026): nothing starts, and every ready job says why.
  const loaded = at(101 / 18, 20);
  assert.deepEqual([loaded.start, loaded.ready.length, loaded.left], [[], 2, { 'the computer has no headroom now': 2 }]);
  assert.equal(at(4.5, 20).start.length, 0, 'at the limit is not below it');
  assert.equal(at(1, 3).start.length, 0, 'too little free memory');
  assert.equal(at(1, 4).start.length, 1);
  assert.equal(hasHeadroom({ load_per_core: 1, free_memory_bytes: 0 }, OPEN), true);
  assert.throws(() => hasHeadroom({ load_per_core: 1, free_memory_bytes: 1 }, { most_load_per_core: 4 }), /headroom must name/);
  const measured = measureHeadroom();
  assert.ok(measured.load_per_core >= 0 && measured.free_memory_bytes > 0);
});

test('a workflow step with no asks is left for its owner, never run; a step with asks and any other task are taken', () => {
  const me = 'ai:take-open-work-mac';
  const named = (id, extra = {}) => job(id, { task: true, assignees: [me], priority: 'medium', sent_at: NOW, sent_by: 'workflow:grow-the-one-tree', ...extra });
  const unasked = named('record:calendar-task:step-cbfb2e:plant-the-seed', { title: 'The seeds are input.seeds when ... read each changed row that is ' });
  const asked = named('record:calendar-task:step-aa11:say', { asks: { do: 'Answer with the one word ready.', submit: { type: 'object' } } });
  const plain = named('record:calendar-task:turn-proof-mac-1', { description: 'Prove a turn on the Mac.' });
  assert.equal(settingsFile.tasks.step_task_prefix, 'record:calendar-task:step-');
  assert.deepEqual([unasked, asked, plain].map(item => unaskedStep(item, settings)), [true, false, false]);
  assert.equal(unaskedStep({ ...unasked, asks: {} }, settings), true, 'empty asks are no asks');
  const { ready, left } = plan({ ...base, agent_id: me, open: [unasked, asked, plain], settings });
  assert.deepEqual(ready.map(item => item.handoff_id).sort(), [asked.handoff_id, plain.handoff_id].sort());
  assert.equal(left['a workflow step with no asks'], 1);
});

test('the declared concurrency cap counts live started receipts across coordinator restart and releases a slot only when ended', async () => {
  const folder = tempFolder(join(tmpdir(), 'take-open-work-cap-'));
  const configured = { ...settings, state_folder: folder, max_concurrent: 1 };
  const states = new Map([['h1', 'open'], ['h2', 'open']]);
  const listeners = new Map();
  let offered = 'h1';
  let starts = 0;
  const call = async (path, body) => {
    if (path === '/handoffs/open-page') return { work: [job(offered, { state: states.get(offered) })], agents: [], next_after: null };
    if (path === '/handoffs/take') states.set(body.handoff_id, 'taken');
    return { handoff: { ...job(body?.handoff_id ?? offered), state: states.get(body?.handoff_id ?? offered), taken_by: 'take-open-work-mac' } };
  };
  const spawnRun = () => {
    starts += 1;
    const events = {};
    listeners.set(offered, events);
    return { pid: process.pid, on: (name, fn) => { events[name] = fn; } };
  };
  const pass = () => runPass({ settings: { ...configured }, call, computer: 'Mac', locate: located, spawnRun,
    now: () => new Date(NOW), measure: () => MEASURED });
  const first = await pass();
  assert.equal(starts, 1);
  offered = 'h2';
  const restarted = await pass();
  assert.deepEqual(restarted.started, []);
  assert.equal(restarted.left['this computer is already running its allowed tasks'], 1);
  assert.equal(states.get('h2'), 'open', 'no claim is made when the old live worker occupies the only slot');
  assert.equal(starts, 1);
  states.set('h1', 'finished');
  listeners.get('h1').close(0);
  await Promise.all(first.runs);
  const next = await pass();
  assert.equal(starts, 2);
  assert.deepEqual(next.started, ['h2']);
  states.set('h2', 'finished');
  listeners.get('h2').close(0);
  await Promise.all(next.runs);
  const stopped = plan({ ...base, settings: { ...settings, max_concurrent: 0 }, open: [job('h3')] });
  assert.deepEqual(stopped.start, []);
  assert.equal(stopped.left['this computer is already running its allowed tasks'], 1);
});

test('never twice: a job started here, one handed to a named agent, one held by another AI, waiting on other work or with something an AI said in the way is left; Trillion\'s own wait is taken', () => {
  const open = [
    job('h1'),
    job('h2', { to_agent: 'someone' }),
    job('h3', { state: 'taken', status: 'taken', hold_until: '2026-09-30T11:00:00.000Z' }),
    job('h4', { status: 'blocked', in_the_way: 'Needs the person to sign in', in_the_way_by: 'some-ai' }),
    job('h7', { status: 'blocked', in_the_way: 'Waiting for any AI', in_the_way_by: 'trillion' }),
    job('h8', { next_step: { kind: 'dependency', on: ['h1'] } }),
    job('h5', { state: 'taken', status: 'taken', hold_until: '2026-09-30T09:00:00.000Z' }),
    job('h6', { state: 'finished', status: 'finished' }),
  ];
  const started = new Map([['h1', { handoff_id: 'h1', mode: 'claim', ended_at: NOW }]]);
  const { ready, left } = plan({ ...base, settings: { ...settings, headroom: OPEN }, started, open });
  assert.deepEqual(ready.map(item => item.handoff_id), ['h5', 'h7']);
  assert.deepEqual(left, { 'no run is measured on this computer yet, so one starts and the next pass measures it': 1, 'already started here': 1, 'handed to a named agent': 1, 'being worked on': 1, 'something is in the way': 1, 'waits for other work': 1 });
});

test('with no shape in tasks.take_unassigned_when (as shipped), this worker takes only the tasks that name its own agent id; the shape {} takes every task naming nobody', () => {
  const me = 'ai:take-open-work-mac';
  const task = (id, assignees) => job(id, { task: true, assignees, priority: 'medium', sent_at: NOW, sent_by: 'ai:sender' });
  const open = [task('t1', []), task('t2', [me]), task('t3', ['ai:someone-else'])];
  assert.deepEqual(settingsFile.tasks.take_unassigned_when, []);
  const { start, left } = plan({ ...base, agent_id: me, open, settings: { ...settings, headroom: OPEN } });
  assert.deepEqual(start.map(item => item.handoff_id), ['t2']);
  assert.deepEqual(left, { 'handed to nobody': 1, 'handed to a named agent': 1 });
  const every = plan({ ...base, agent_id: me, open, settings: { ...settings, headroom: OPEN, tasks: { ...settings.tasks, take_unassigned_when: [{}] } } });
  assert.deepEqual(every.ready.map(item => item.handoff_id), ['t1', 't2']);
});

// A waiting workflow step as the give writes it: its details (for, asks, told_as) are the task's own fields.
const stepTask = (id, details = {}, extra = {}) => job(id, { task: true, assignees: [], priority: 'medium', sent_at: NOW, sent_by: 'workflow:some-recipe',
  for: 'anyone', asks: { do: 'Answer with the one word ready.', submit: { type: 'object', required: ['word'] } }, told_as: { source: 'workflow-step-answered', event_id: `${id}:say` }, ...details, ...extra });
const ENGINE_STEPS = [{ 'told_as.source': ['workflow-step-answered'], for: ['anyone', 'ai'], 'asks.submit': true, 'asks.checks': false }];

test('a task naming nobody is taken only when it fits a declared shape: listed values, true for present, false for absent or empty', () => {
  assert.equal(takesUnassigned(stepTask('s1'), ENGINE_STEPS), true);
  assert.equal(takesUnassigned(stepTask('s2', { for: 'ai' }), ENGINE_STEPS), true);
  assert.equal(takesUnassigned(stepTask('s3', { asks: { do: 'x', submit: { type: 'object' }, checks: [] } }), ENGINE_STEPS), true, 'an empty checks list holds nothing');
  // A step a live session holds (a wf run) tells its answer under another source, so this shape leaves it.
  assert.equal(takesUnassigned(stepTask('s4', { told_as: { source: 'wf-step-answered' } }), ENGINE_STEPS), false);
  assert.equal(takesUnassigned(stepTask('s5', { for: 'person:someone' }), ENGINE_STEPS), false);
  assert.equal(takesUnassigned(stepTask('s6', { asks: { do: 'x', submit: { type: 'object' }, checks: ['At least three are listed'] } }), ENGINE_STEPS), false);
  assert.equal(takesUnassigned(stepTask('s7', { asks: { do: 'x' } }), ENGINE_STEPS), false, 'no submit shape: no answer could be checked');
  assert.equal(takesUnassigned(stepTask('s8'), []), false);
  assert.equal(takesUnassigned(stepTask('s9'), [{}]), true);
  // Shapes are tried in turn: a task that fits any one is taken.
  assert.equal(takesUnassigned(stepTask('s10', { told_as: { source: 'wf-step-answered' } }), [...ENGINE_STEPS, { handoff_id: ['s10'] }]), true);
  assert.throws(() => takesUnassigned(stepTask('s11'), [{ for: 'anyone' }]), /for must be a list of values, true or false/);
  assert.throws(() => takesUnassigned(stepTask('s12'), { for: ['anyone'] }), /must be a list of task shapes/);
});

test('a computer declaring the engine step shape claims those steps naming nobody, leaves the others, and the prompt carries the step\'s own input', () => {
  const me = 'ai:take-open-work-mac';
  const scoped = { ...settings, headroom: OPEN, tasks: { ...settings.tasks, take_unassigned_when: ENGINE_STEPS } };
  const open = [
    stepTask('s1', { asks: { do: 'List what the old code does', submit: { type: 'object' }, old: ['tools/a.mjs'], fact: { after: 'x' } } }),
    stepTask('s2', { told_as: { source: 'wf-step-answered' } }),
    job('t3', { task: true, assignees: [], priority: 'medium', sent_at: NOW, sent_by: 'ai:sender' }),
  ];
  const { start, left } = plan({ ...base, agent_id: me, open, settings: scoped });
  assert.deepEqual(start.map(item => item.handoff_id), ['s1']);
  assert.deepEqual(left, { 'handed to nobody': 2 });
  const words = /earlier steps' answers\): (.*?)\. Write the result file/;
  assert.deepEqual(JSON.parse(start[0].prompt.match(words)[1]), { step: { old: ['tools/a.mjs'], fact: { after: 'x' } } });
  assert.doesNotMatch(start[0].prompt, /"do":/);
  // A step of an engine run is also given that run's input and its earlier steps' answers, which its words may name.
  const run = { run: 'r1', input: { links: ['https://example.com/a'] }, answers: { read: { rows: [{ words: 'a seed' }] } }, definition: { steps: [] } };
  const ran = plan({ ...base, agent_id: me, open: [stepTask('s5', { told_as: { source: 'workflow-step-answered', payload: { run } } })], settings: scoped });
  assert.deepEqual(JSON.parse(ran.start[0].prompt.match(words)[1]), { run_input: run.input, earlier_answers: run.answers });
  const bare = plan({ ...base, agent_id: me, open: [stepTask('s4')], settings: scoped });
  assert.match(bare.start[0].prompt, /earlier steps' answers\): none\. Write the result file/);
});

test('a step addressed to the actor that started its run is taken by the computer that actor is on; another computer leaves it', () => {
  const me = 'ai:take-open-work-mac';
  // tasks.acts_for: the person whose engine runs here, and every chat or program named on this computer.
  const STEPS = { 'told_as.source': ['wf-step-answered', 'workflow-step-answered'] };
  const here = { ...settings, headroom: OPEN, tasks: { ...settings.tasks, acts_for: [{ id: 'person-account' }, { id_ends_with: '-on-macbook-pro-4', when: STEPS }] } };
  const addressed = (id, starter) => stepTask(id, { told_as: { source: 'wf-step-answered' } }, { assignees: [starter] });
  const open = [
    addressed('s1', 'ai:claude-code-0a95cb9afc5c-on-macbook-pro-4'),
    addressed('s2', 'ai:terminal-on-macbook-pro-4'),
    addressed('s3', 'person-account'),
    addressed('s4', 'ai:codex-1234567890ab-on-another-mac'),
    addressed('s5', 'ai:nightly-script'),
    stepTask('s6', { told_as: { source: 'wf-step-answered' } }),
    // A task handed between chats on this computer is not a workflow step: the row's when leaves it.
    job('t7', { task: true, assignees: ['ai:codex-899639754521-on-macbook-pro-4'], priority: 'medium', sent_at: NOW, sent_by: 'ai:sender' }),
  ];
  const { ready, left } = plan({ ...base, agent_id: me, open, settings: here });
  assert.deepEqual(ready.map(item => item.handoff_id), ['s1', 's2', 's3']);
  assert.deepEqual(left, { 'no run is measured on this computer yet, so one starts and the next pass measures it': 2, 'handed to a named agent': 3, 'handed to nobody': 1 });
  assert.deepEqual(ready.map(item => [item.mode, item.acting_for]), [['claim', 'ai:claude-code-0a95cb9afc5c-on-macbook-pro-4'], ['claim', 'ai:terminal-on-macbook-pro-4'], ['claim', 'person-account']]);
  assert.equal(plan({ ...base, agent_id: me, open: [addressed('s8', me)], settings: here }).start[0].acting_for, undefined, 'a task naming this worker is taken as itself');
  // Acting for nobody (as shipped), the same steps are all left.
  assert.deepEqual(settingsFile.tasks.acts_for ?? [], []);
  assert.deepEqual(plan({ ...base, agent_id: me, open, settings: { ...settings, headroom: OPEN } }).start, []);
  assert.equal(actedFor(here, addressed('s9', 'ai:other')), null);
  assert.equal(actedFor(here, { ...addressed('s9', 'ai:other'), assignees: ['ai:other', 'ai:x-on-macbook-pro-4'] }), 'ai:x-on-macbook-pro-4');
  assert.equal(actedFor(here, addressed('s10', 'ai:x-on-macbook-pro-40')), null, 'the end is matched as written, never as a pattern');
  assert.throws(() => actedFor({ tasks: { acts_for: [{ id: '' }] } }, addressed('s', 'a')), /each row is/);
  assert.throws(() => actedFor({ tasks: { acts_for: [{ id: 'a', id_ends_with: 'b' }] } }, addressed('s', 'a')), /each row is/);
  assert.throws(() => actedFor({ tasks: { acts_for: [{ id: 'a', when: ['x'] }] } }, addressed('s', 'a')), /each row is/);
  assert.throws(() => actedFor({ tasks: { acts_for: [{ id: 'a', when: { for: 'anyone' } }] } }, addressed('s', 'a')), /must be a list of values, true or false/);
  assert.throws(() => actedFor({ tasks: { acts_for: { id: 'a' } } }, addressed('s', 'a')), /must be a list/);
});

test('a step addressed to a chat is taken for it only once that chat has stalled or ended, never while it still works', t => {
  const root = tempFolder(join(tmpdir(), 'take-open-work-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const nowMs = Date.parse(NOW);
  const STEPS = { 'told_as.source': ['wf-step-answered'] };
  const chats = [{ ...settings.chats.find(row => row.id === 'claude-code'), session_file: `${root}/projects/*/{session}.jsonl` }, ...settings.chats.filter(row => row.id !== 'claude-code')];
  const here = { ...settings, chats, headroom: OPEN, tasks: { ...settings.tasks, acts_for: [{ id_ends_with: '-on-mac', when: STEPS, its_chat: { from_id: '^ai:(?<chat>[a-z0-9-]+?)-(?<session>[a-z0-9]{12})-on-' } }] } };
  const chatFile = (session, minutesAgo) => {
    const file = join(root, 'projects', 'a-project', `106e3b71-1c61-4fd2-b8a2-${session}.jsonl`);
    mkdirSync(join(root, 'projects', 'a-project'), { recursive: true });
    writeFileSync(file, '{}\n');
    utimesSync(file, new Date(nowMs - minutesAgo * 60_000), new Date(nowMs - minutesAgo * 60_000));
  };
  chatFile('0a95cb9afc5c', 1);
  chatFile('26d266e884cf', here.chat_idle_minutes + 1);
  const step = (id, starter) => stepTask(id, { told_as: { source: 'wf-step-answered' } }, { assignees: [starter] });
  const open = [
    step('live', 'ai:claude-code-0a95cb9afc5c-on-mac'),
    step('stalled', 'ai:claude-code-26d266e884cf-on-mac'),
    step('gone', 'ai:claude-code-c85e9335c962-on-mac'),
    step('untold', 'ai:lane-uploads-on-mac'),
    step('no-file-kind', 'ai:opencode-1234567890ab-on-mac'),
  ];
  assert.equal(chatFileOfActor(here, here.tasks.acts_for[0], 'ai:claude-code-0a95cb9afc5c-on-mac'), `${root}/projects/*/*0a95cb9afc5c.jsonl`);
  const live = liveActorChats(here, new Set(open.flatMap(item => item.assignees)), nowMs);
  assert.deepEqual([...live].sort(), ['ai:claude-code-0a95cb9afc5c-on-mac', 'ai:lane-uploads-on-mac', 'ai:opencode-1234567890ab-on-mac']);
  const { ready, left } = plan({ ...base, agent_id: 'ai:take-open-work-mac', open, settings: here, liveChats: live });
  assert.deepEqual(ready.map(item => [item.handoff_id, item.acting_for]), [['stalled', 'ai:claude-code-26d266e884cf-on-mac'], ['gone', 'ai:claude-code-c85e9335c962-on-mac']]);
  assert.deepEqual(left, { 'its chat is still live': 3, 'no run is measured on this computer yet, so one starts and the next pass measures it': 1 });
  // Once the live chat stops writing for chat_idle_minutes, its step is taken.
  chatFile('0a95cb9afc5c', here.chat_idle_minutes + 1);
  assert.equal(liveActorChats(here, new Set(['ai:claude-code-0a95cb9afc5c-on-mac']), nowMs).size, 0);
  assert.throws(() => actedFor({ tasks: { acts_for: [{ id: 'a', its_chat: {} }] } }, step('s', 'a')), /its_chat/);
});

test('a task whose step names checks no run of it judges is left before any claim, so no AI run is spent on an answer the finish would refuse; one whose run judges them is taken', () => {
  const me = 'ai:take-open-work-mac';
  const checked = { do: 'Plant the seed.', submit: { type: 'object' }, checks: ['The root task id is given.'] };
  const elsewhere = { source: 'some-other-road', event_id: 's1:say' };
  const open = [stepTask('s1', { assignees: [me], asks: checked, told_as: elsewhere }), stepTask('s2', { assignees: [me], asks: { ...checked, checks: [] }, told_as: elsewhere })];
  const { start, left } = plan({ ...base, agent_id: me, open, settings: { ...settings, headroom: OPEN } });
  assert.deepEqual(start.map(item => item.handoff_id), ['s2']);
  assert.deepEqual(left, { 'the task names checks, which this computer does not evaluate': 1 });
  // The same checked step told back by an engine run (tasks.checks_judged_by_their_run) is taken: that run judges its checks.
  const judged = plan({ ...base, agent_id: me, open: [stepTask('s3', { assignees: [me], asks: checked })], settings: { ...settings, headroom: OPEN } });
  assert.deepEqual(judged.start.map(item => item.handoff_id), ['s3']);
  assert.match(judged.start[0].prompt, /meet each one: The root task id is given\./);
});

test('a task whose step\'s submit names a keyword this computer does not check is left before any claim; one using the checked keywords is claimed', () => {
  const me = 'ai:take-open-work-mac';
  const submit = extra => ({ type: 'object', required: ['capabilities'], properties: { capabilities: { type: 'array', minItems: 1, items: { type: 'object', properties: { id: { type: 'string', minLength: 1, description: 'short id' }, ...extra } } } } });
  const open = [stepTask('s1', { assignees: [me], asks: { do: 'List them', submit: submit({}) } }), stepTask('s2', { assignees: [me], asks: { do: 'List them', submit: submit({ at: { type: 'string', format: 'date' } }) } })];
  const { start, left } = plan({ ...base, agent_id: me, open, settings: { ...settings, headroom: OPEN } });
  assert.deepEqual(start.map(item => item.handoff_id), ['s1']);
  assert.deepEqual(left, { 'the step\'s submit names the keyword "format", which this computer does not check': 1 });
});

test('a chat\'s work goes back to that idle chat, one run per chat, and waits when the chat is busy, owned or unknown here', () => {
  const chatSource = 'claude-code:aaaa-1111';
  const from = (id, source_id) => job(id, { input: { arrived: { source_id } } });
  const chats = new Map([[chatSource, { cwd: '/projects/one', idle: true, bytes: 1000 }], ['codex:bbbb', { cwd: '/projects/two', idle: false, bytes: 1000 }], ['codex:huge', { cwd: '/projects/three', idle: true, bytes: settings.chat_largest_bytes + 1 }]]);
  const { start, left } = plan({ ...base, chats, open: [from('h1', chatSource), from('h2', chatSource), from('h3', 'codex:bbbb'), from('h4', 'x-coredata://note/p1'), from('h5', 'codex:owned'), from('h6', 'codex:huge')], agents: [{ agent_id: 'codex-owned', takes_work: true, source_id: 'codex:owned' }] });
  assert.equal(start.length, 1);
  const [run] = start;
  assert.equal(run.mode, 'chat');
  assert.equal(run.agent_id, 'chat-aaaa-1111');
  assert.equal(run.cwd, '/projects/one');
  assert.match(run.prompt, /start_workflow with purpose "coordinate-work-with-cheapest-capable-agents", a request_key of "h1"/);
  assert.deepEqual(run.command, ['claude', '-p', '--resume', 'aaaa-1111', run.prompt, '--permission-mode', 'bypassPermissions']);
  assert.match(run.prompt, /source_id "claude-code:aaaa-1111"/);
  assert.deepEqual(left, { 'its chat is busy': 2, 'waits for its own chat': 2, 'its chat is too long to resume': 1 });
  // A chat already running here is busy until its run ends.
  const busy = plan({ ...base, chats, open: [from('h2', chatSource)], started: new Map([['h1', { handoff_id: 'h1', mode: 'chat', source_id: chatSource }]]) });
  assert.equal(busy.start.length, 0);
});

test('an open handoff named for its source chat resumes that exact idle chat', () => {
  const source_id = 'claude-code:aaaa-1111';
  const owner = 'session-claude-code-aaaa-1111';
  const open = [job('h1', { to_agent: owner, input: { arrived: { source_id, from_person: true } } })];
  const chats = new Map([[source_id, { cwd: '/projects/one', idle: true, bytes: 100 }]]);
  const agents = [{ agent_id: owner, takes_work: true, source_id }];
  const result = plan({ ...base, open, agents, chats });
  assert.deepEqual(result.start.map(item => item.handoff_id), ['h1']);
  assert.equal(result.start[0].mode, 'chat');
  assert.equal(result.start[0].agent_id, owner);
  assert.match(result.start[0].prompt, /session-claude-code-aaaa-1111/);
});

test('a chat file is read a block at a time, never whole: lines across blocks stay whole, and reading stops once found', () => {
  // A long session's file passes the largest string Node can make (512 MB); reading it whole stopped every pass.
  const root = tempFolder(join(tmpdir(), 'take-open-work-'));
  const file = join(root, 'long.jsonl');
  const long = 'x'.repeat((1 << 20) + 17);
  writeFileSync(file, `${JSON.stringify({ type: 'meta', pad: long })}\n${JSON.stringify({ cwd: '/work/sample/proj' })}\n${'{"more":1}\n'.repeat(300000)}`);
  const seen = [];
  eachLine(file, line => { seen.push(line.length); return line.includes('cwd'); });
  assert.equal(seen.length, 2, 'stops at the line it needs');
  assert.equal(seen[0], JSON.stringify({ type: 'meta', pad: long }).length, 'a line longer than a block comes back whole');
  let count = 0;
  eachLine(file, () => { count += 1; return false; });
  assert.equal(count, 300003, 'every line, the last empty one included');
  assert.equal(tailOf(file, 11), '{"more":1}\n');
});

test('chat rows find the session file and its working folder, and say whether the chat is idle', () => {
  const root = tempFolder(join(tmpdir(), 'take-open-work-'));
  mkdirSync(join(root, 'p', 'proj'), { recursive: true });
  const file = join(root, 'p', 'proj', 'aaaa.jsonl');
  writeFileSync(file, `${JSON.stringify({ type: 'meta' })}\n${JSON.stringify({ cwd: '/work/sample/proj' })}\n`);
  const rows = { ...settings, chats: [{ id: 'c', source_prefix: 'c:', session_file: `${root}/p/*/{session}.jsonl`, working_folder_at: ['cwd'], command: ['x'] }] };
  assert.deepEqual(chatOf(rows, 'c:aaaa').session, 'aaaa');
  const nowMs = Date.parse(NOW);
  utimesSync(file, new Date(nowMs - 2 * 3600_000), new Date(nowMs - 2 * 3600_000));
  const size = statSync(file).size;
  assert.deepEqual(findChats(rows, ['c:aaaa', 'c:none', 'other:1'], nowMs), new Map([['c:aaaa', { cwd: '/work/sample/proj', idle: true, quiet: true, bytes: size }]]));
  utimesSync(file, new Date(nowMs - 60_000), new Date(nowMs - 60_000));
  assert.equal(findChats(rows, ['c:aaaa'], nowMs).get('c:aaaa').idle, false);
});

test('a started record is created once: a second claim of the same handoff is refused', () => {
  const records = startedRecords(tempFolder(join(tmpdir(), 'take-open-work-')));
  assert.equal(records.claim({ handoff_id: 'h1', started_at: NOW }), true);
  assert.equal(records.claim({ handoff_id: 'h1', started_at: NOW }), false);
  records.update('h1', { pid: 42 });
  assert.equal(records.all().get('h1').pid, 42);
  records.update('h1', { ended_at: NOW });
  assert.equal(records.rearm('h1'), 2);
  assert.equal(records.all().has('h1'), false);
  assert.equal(records.claim({ handoff_id: 'h1', attempt: 2, started_at: NOW }), true);
});

test('a pass claims by id, starts the AI once, and a second pass starts nothing for the same job', async () => {
  const folder = tempFolder(join(tmpdir(), 'take-open-work-'));
  const calls = [];
  let finished = false;
  const call = async (path, body) => {
    calls.push([path, body]);
    if (path === '/handoffs/open-page') return body.after
      ? { work: [job('h1', { state: finished ? 'finished' : 'open' })], agents: [], next_after: null }
      : { work: [job('h2', { to_agent: 'x' })], agents: [], next_after: 'h2' };
    if (path === '/handoffs/take') return { handoff: { handoff_id: body.handoff_id, state: 'taken' } };
    if (path === '/handoffs/read') return { handoff: { handoff_id: body.handoff_id, state: finished ? 'finished' : 'taken', taken_by: 'take-open-work-mac', summary: 'done' } };
    return {};
  };
  const spawned = [];
  const spawnRun = (command, args) => {
    spawned.push([command, ...args]);
    const listeners = {};
    setTimeout(() => { finished = true; listeners.close?.(0); }, 5);
    return { pid: process.pid, on: (name, fn) => { listeners[name] = fn; } };
  };
  const pass = await runPass({ locate: located, settings: { ...settings, state_folder: folder }, call, computer: 'Mac', spawnRun, now: () => new Date(NOW) });
  assert.deepEqual(pass.started, ['h1']);
  assert.deepEqual(await Promise.all(pass.runs), [{ handoff_id: 'h1', code: 0, finished: true }]);
  assert.equal(spawned.length, 1);
  assert.deepEqual(calls.filter(([path]) => path === '/handoffs/take').map(([, body]) => body), [{ agent_id: 'take-open-work-mac', handoff_id: 'h1' }]);
  assert.ok(calls.some(([path, body]) => path === '/agents/publish' && body.agent_id === 'take-open-work-mac' && body.capacity.headroom === settings.headroom));
  finished = false;
  const again = await runPass({ locate: located, settings: { ...settings, state_folder: folder }, call, computer: 'Mac', spawnRun, now: () => new Date(NOW) });
  assert.deepEqual(again.started, []);
  assert.equal(again.left['already started here'], 1);
  assert.equal(spawned.length, 1);
});

test('a run that ends without finishing its claimed job releases it immediately with the reason', async () => {
  const folder = tempFolder(join(tmpdir(), 'take-open-work-'));
  const calls = [];
  const call = async (path, body) => {
    calls.push([path, body]);
    if (path === '/handoffs/open-page') return { work: [job('h1')], agents: [], next_after: null };
    if (path === '/handoffs/take') return { handoff: { handoff_id: body.handoff_id } };
    if (path === '/handoffs/read') return { handoff: { handoff_id: body.handoff_id, state: 'taken', taken_by: 'take-open-work-mac' } };
    return {};
  };
  const spawnRun = () => { const listeners = {}; setTimeout(() => listeners.close?.(3), 5); return { pid: process.pid, on: (name, fn) => { listeners[name] = fn; } }; };
  const pass = await runPass({ locate: located, settings: { ...settings, state_folder: folder }, call, computer: 'Mac', spawnRun, now: () => new Date(NOW) });
  await Promise.all(pass.runs);
  const released = calls.find(([path]) => path === '/handoffs/release');
  assert.equal(released[1].agent_id, 'take-open-work-mac');
  assert.match(released[1].because, /exit 3/);
  assert.equal(calls.some(([path]) => path === '/handoffs/in-the-way'), false);
});

test('the work AI receives a keychain-backed Trillion MCP config without the account key', () => {
  const folder = tempFolder(join(tmpdir(), 'take-open-work-mcp-'));
  mkdirSync(join(folder, 'runs'));
  const production = { ...settingsFile, state_folder: folder };
  const claude = production.ais.find(row => row.id === 'claude');
  const command = withWorkMcp({ handoff_id: 'h1', ai_id: 'claude', work_mcp: claude.work_mcp }, claude.command, production, folder,
    { runtime: '/app/node', bridge: '/app/harness/keychain-mcp-bridge.mjs' });
  assert.deepEqual(command.slice(0, 4), ['claude', '--mcp-config', join(folder, 'runs', 'h1.mcp.json'), '--strict-mcp-config']);
  const config = readFileSync(join(folder, 'runs', 'h1.mcp.json'), 'utf8');
  assert.deepEqual(JSON.parse(config), { mcpServers: { trillion: { command: '/app/node', args: ['/app/harness/keychain-mcp-bridge.mjs'] } } });
  assert.doesNotMatch(`${command.join(' ')} ${config}`, /nm_[A-Za-z0-9]/);
  const codex = production.ais.find(row => row.id === 'codex');
  const codexCommand = withWorkMcp({ handoff_id: 'h2', ai_id: 'codex', work_mcp: codex.work_mcp }, codex.command, production, folder,
    { runtime: '/app/node', bridge: '/app/harness/keychain-mcp-bridge.mjs' });
  assert.deepEqual(codexCommand.slice(0, 6), ['codex', 'exec', '-c', 'mcp_servers.trillion.command="/app/node"', '-c', 'mcp_servers.trillion.args=["/app/harness/keychain-mcp-bridge.mjs"]']);
});

test('a failed Trillion MCP preflight leaves the job unclaimed and records the runnable AI trouble', async () => {
  const folder = tempFolder(join(tmpdir(), 'take-open-work-preflight-'));
  const calls = [];
  const call = async (path, body) => {
    calls.push([path, body]);
    if (path === '/handoffs/open-page') return { work: [job('h1')], agents: [], next_after: null };
    return {};
  };
  const production = { ...settingsFile, headroom: OPEN, use_ai: 'codex', working_folder: '/work', triage: undefined, state_folder: folder };
  const pass = await runPass({ locate: located, settings: production, call, computer: 'Mac', spawnRun: () => { throw new Error('must not spawn'); },
    checkConnection: async () => { throw new Error('Auth required'); }, now: () => new Date(NOW) });
  assert.deepEqual(pass.started, []);
  assert.equal(calls.some(([path]) => path === '/handoffs/take'), false);
  assert.match(calls.filter(([path]) => path === '/agents/publish').at(-1)[1].description, /MCP preflight failed.*Auth required/);
});

test('a timed out AI releases its claim and gives the next chosen AI a turn', async () => {
  const folder = tempFolder(join(tmpdir(), 'take-open-work-timeout-'));
  const calls = [];
  const call = async (path, body) => {
    calls.push([path, body]);
    if (path === '/handoffs/open-page') return { work: [job('h1')], agents: [], next_after: null };
    if (path === '/handoffs/read') return { handoff: { handoff_id: 'h1', state: 'taken', taken_by: 'take-open-work-mac', generation: 1 } };
    return { handoff: { handoff_id: 'h1' } };
  };
  const spawnRun = () => {
    const listeners = {};
    return { pid: process.pid, on: (name, fn) => { listeners[name] = fn; }, kill: () => { listeners.close?.(143); } };
  };
  const pass = await runPass({ locate: located, settings: { ...settings, ai_order: ['codex', 'claude'], use_ai: 'codex', state_folder: folder, run_timeout_minutes: 0.0001 }, call, computer: 'Mac', spawnRun, now: () => new Date(NOW) });
  assert.deepEqual(await Promise.all(pass.runs), [{ handoff_id: 'h1', code: 143, finished: false, timeout: true, released: true }]);
  assert.ok(calls.some(([path]) => path === '/handoffs/release'));
  // A timeout alone does not rest the AI (the account may have been the one failing): why is kept and shown on the card.
  assert.equal(existsSync(join(folder, 'resting.json')), false);
  assert.match(JSON.parse(readFileSync(join(folder, 'trouble.json'), 'utf8')).codex.what, /timed out after/);
  const card = calls.filter(([path]) => path === '/agents/publish').at(-1)[1];
  assert.match(card.description, /timed out after/);
  assert.equal(card.capacity.trouble[0].ai, 'codex');
});

test('a timeout whose words say the usage limit was reached rests the AI until the reset they name, and the card says so', async () => {
  const folder = tempFolder(join(tmpdir(), 'take-open-work-timeout-limit-'));
  const calls = [];
  const lines = [];
  const call = async (path, body) => {
    calls.push([path, body]);
    if (path === '/handoffs/open-page') return { work: [job('h1')], agents: [], next_after: null };
    if (path === '/handoffs/read') return { handoff: { handoff_id: 'h1', state: 'taken', taken_by: 'take-open-work-mac', generation: 1 } };
    return { handoff: { handoff_id: 'h1' } };
  };
  const spawnRun = () => {
    const listeners = {};
    writeFileSync(join(folder, 'runs', 'h1.log'), "You've hit your weekly limit · resets Oct 13 at 7am (America/Los_Angeles)\n");
    return { pid: process.pid, on: (name, fn) => { listeners[name] = fn; }, kill: () => { listeners.close?.(143); } };
  };
  mkdirSync(join(folder, 'runs'), { recursive: true });
  const at = new Date('2026-10-08T19:45:00.000Z');
  const pass = await runPass({ locate: located, settings: { ...settings, ai_order: ['claude', 'codex'], use_ai: 'claude', state_folder: folder, run_timeout_minutes: 0.0001 }, call, computer: 'Mac', spawnRun, now: () => at, log: entry => lines.push(entry) });
  await Promise.all(pass.runs);
  assert.equal(JSON.parse(readFileSync(join(folder, 'resting.json'), 'utf8')).claude.until, '2026-10-13T14:00:00.000Z');
  assert.deepEqual(lines.find(entry => entry.did === 'rested'), { did: 'rested', ai: 'claude', until: '2026-10-13T14:00:00.000Z', because: lines.find(entry => entry.did === 'rested').because });
  assert.match(lines.find(entry => entry.did === 'rested').because, /weekly limit/);
  assert.match(calls.find(([path]) => path === '/handoffs/release')[1].because, /rests until 2026-10-13T14:00:00.000Z/);
  const card = calls.filter(([path]) => path === '/agents/publish').at(-1)[1];
  assert.match(card.description, /Claude Code resting until 2026-10-13T14:00:00.000Z because/);
  assert.equal(card.capacity.resting[0].ai, 'claude');
});

test('when every chosen AI rests, the card says so and the first is not silently picked', () => {
  const rested = { ...settings, ai_order: ['codex', 'claude'], resting: { codex: '2026-09-30T12:00:00.000Z', claude: '2026-09-30T13:00:00.000Z' }, resting_because: { codex: 'a', claude: 'b' } };
  const card = takerCard(rested, 'Mac', NOW);
  assert.equal(card.capacity.all_resting, true);
  assert.match(card.description, /Every chosen AI is resting/);
  assert.match(card.description, /Codex resting until 2026-09-30T12:00:00.000Z because a/);
  assert.equal(takerCard({ ...rested, resting: { codex: rested.resting.codex } }, 'Mac', NOW).capacity.all_resting, false);
  assert.equal(takerCard({ ...rested, resting: {} }, 'Mac', NOW).capacity.resting, undefined);
});

test('a program that cannot start gives the job back, does not rest its AI, and is shown on the card', async () => {
  const folder = tempFolder(join(tmpdir(), 'take-open-work-nostart-'));
  const calls = [];
  const call = async (path, body) => {
    calls.push([path, body]);
    if (path === '/handoffs/open-page') return { work: [job('h1')], agents: [], next_after: null };
    if (path === '/handoffs/take') return { handoff: { handoff_id: 'h1' } };
    if (path === '/handoffs/read') return { handoff: { handoff_id: 'h1', state: 'taken', taken_by: 'take-open-work-mac', generation: 1 } };
    return {};
  };
  const spawnRun = () => { const listeners = {}; setTimeout(() => { listeners.error?.(new Error('spawn claude ENOENT')); listeners.close?.(-2); }, 5); return { pid: undefined, on: (name, fn) => { listeners[name] = fn; } }; };
  const pass = await runPass({ locate: located, settings: { ...settings, state_folder: folder }, call, computer: 'Mac', spawnRun, now: () => new Date(NOW) });
  const [ended] = await Promise.all(pass.runs);
  assert.equal(ended.started, false);
  assert.equal(existsSync(join(folder, 'resting.json')), false);
  assert.match(calls.find(([path]) => path === '/handoffs/release')[1].because, /could not be started.*ENOENT/);
  assert.match(calls.filter(([path]) => path === '/agents/publish').at(-1)[1].description, /could not start: spawn claude ENOENT/);
});

test('a usage-limit message that names its reset rests until then, in its own time zone; none named rests limit_rest_hours', () => {
  const now = Date.parse('2026-10-08T19:45:00.000Z');
  assert.equal(limitResetAt(settings, "You've hit your weekly limit · resets Oct 13 at 7am (America/Los_Angeles)", now), '2026-10-13T14:00:00.000Z');
  assert.equal(limitResetAt(settings, "You've hit your limit · resets 3:30pm (Europe/London)", now), '2026-10-09T14:30:00.000Z');
  assert.equal(limitResetAt(settings, "resets 7am (America/Los_Angeles)", now), '2026-10-09T14:00:00.000Z', 'already past today: the next such time');
  assert.equal(limitResetAt(settings, "resets Oct 1 at 12am (UTC)", now), '2027-10-01T00:00:00.000Z', 'a date already past is next year\'s');
  assert.equal(limitResetAt(settings, "resets Dec 25 at 12pm (Nowhere/Land)", now), null);
  assert.equal(limitResetAt(settings, "You've hit your weekly limit · resets Oct 6", now), null);
  assert.equal(restUntil(settings, 'usage_limit_reached', now), new Date(now + settings.limit_rest_hours * 3_600_000).toISOString());
  assert.equal(restUntil(settings, "resets Oct 13 at 7am (America/Los_Angeles)", now), '2026-10-13T14:00:00.000Z');
});

test('a dated CLI limit in a failed JSON turn rests until its named local date, not six hours or next year', async () => {
  const { reachedLimit } = await import('../harness/take-open-work.mjs');
  const now = Date.parse('2026-12-04T06:43:12Z');
  const message = 'You’ve hit your usage limit. Try again at Dec 10th, 2026 1:50 AM.';
  const rows = [
    message,
    JSON.stringify({type: 'error', message}),
    JSON.stringify({type: 'turn.failed', error: {message}}),
    JSON.stringify({type: 'item.completed', item: {type: 'error', message}}),
  ];
  for (const words of rows) {
    assert.equal(reachedLimit(settings, words), true);
    assert.equal(restUntil(settings, words, now), new Date(2026, 11, 10, 1, 50).toISOString());
  }
  assert.equal(reachedLimit(settings, JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text: message}})), false);
  assert.equal(reachedLimit(settings, JSON.stringify({type: 'tool.result', message})), false);
  assert.equal(limitResetAt(settings, 'Try again at Dec 10th, 2025 1:50 AM.', now), null);
  assert.equal(limitResetAt(settings, 'Try again at Dec 32nd, 2026 1:50 AM.', now), null);
  assert.equal(limitResetAt(settings, 'Try again at Feb 30th, 2027 1:50 AM.', now), null);
  assert.equal(limitResetAt(settings, 'Try again at Dec 10th, 2026 1:90 AM.', now), null);
});

test('a Claude settings file kept on this computer is added right after claude in every claude command, and nothing else changes', () => {
  const plain = withComputerArgs(settingsFile, {});
  assert.equal(plain, settingsFile, 'no setting, no change');
  const routed = withComputerArgs(settingsFile, { claude_settings_file: '/p/proxy.json' });
  assert.deepEqual(routed.ais[0].command.slice(0, 3), ['claude', '--settings', '/p/proxy.json']);
  assert.deepEqual(routed.ais[0].command.slice(3), settingsFile.ais[0].command.slice(1));
  assert.deepEqual(routed.ais[1].command, settingsFile.ais[1].command, 'codex is untouched');
  const chat = routed.chats.find(row => row.id === 'claude-code');
  assert.deepEqual(chat.command.slice(0, 3), ['claude', '--settings', '/p/proxy.json']);
  assert.deepEqual(chat.retry_command.slice(0, 3), ['claude', '--settings', '/p/proxy.json']);
  assert.deepEqual(routed.chats.find(row => row.id === 'codex').command, settingsFile.chats.find(row => row.id === 'codex').command);
  const haiku = routed.triage.models.find(row => row.id === 'claude-haiku');
  assert.deepEqual(haiku.command.slice(0, 3), ['claude', '--settings', '/p/proxy.json']);
  assert.ok(haiku.command.includes('--setting-sources'));
  assert.deepEqual(routed.triage.models.find(row => row.id === 'codex-small').command, settingsFile.triage.models.find(row => row.id === 'codex-small').command);
  assert.equal(withComputerArgs(settingsFile, { claude_settings_file: '~/p.json' }).ais[0].command[2], `${homedir()}/p.json`);
  assert.equal(plan({ ...base, settings: routed, open: [job('h1')] }).start[0].command[1], '--settings');
});

test('a job the account will not hand over is recorded and not run', async () => {
  const folder = tempFolder(join(tmpdir(), 'take-open-work-'));
  const call = async path => (path === '/handoffs/open-page' ? { work: [job('h1')], agents: [], next_after: null } : path === '/handoffs/take' ? { handoff: null, note: 'h1 is not waiting' } : {});
  let spawned = 0;
  const pass = await runPass({ locate: located, settings: { ...settings, state_folder: folder }, call, computer: 'Mac', spawnRun: () => { spawned += 1; }, now: () => new Date(NOW) });
  assert.deepEqual(pass.started, []);
  assert.equal(spawned, 0);
  assert.equal(startedRecords(folder).all().get('h1').refused, 'h1 is not waiting');
});

test('an answer saying to send again is sent again, and other refusals are not', async () => {
  const real = globalThis.fetch;
  const answers = [[503, { error: 'busy' }, '5'], [200, { ok: true }]];
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push([url, init.headers.authorization]);
    const [status, body, after] = answers.shift();
    return new Response(JSON.stringify(body), { status, headers: after ? { 'retry-after': after } : {} });
  };
  const waited = [];
  try {
    const call = accountCaller('https://example.test/', 'k', { wait: async seconds => { waited.push(seconds); } });
    assert.deepEqual(await call('/handoffs/read', {}), { ok: true });
    assert.deepEqual(waited, [5]);
    assert.deepEqual(seen, [['https://example.test/mcp/api/handoffs/read', 'Bearer k'], ['https://example.test/mcp/api/handoffs/read', 'Bearer k']]);
    answers.push([400, { error: 'No handoff' }]);
    await assert.rejects(call('/handoffs/read', {}), /No handoff/);
  } finally { globalThis.fetch = real; }
});

test('work from a place with no chat is claimed once the account says any AI may take it, and waits before that', () => {
  const note = extra => job('h1', { input: { arrived: { source_id: 'note-17' } }, ...extra });
  assert.equal(plan({ ...base, open: [note({ anyone_from: '2026-09-30T11:00:00.000Z' })] }).left['waits for its own chat'], 1);
  const { start } = plan({ ...base, open: [note({ anyone_from: '2026-09-30T09:00:00.000Z' })] });
  assert.equal(start[0].mode, 'claim');
  assert.equal(start[0].agent_id, 'take-open-work-mac');
});

test('a chat too long to resume, or busy, gives its work to the chosen AI once the chat has had its turn', () => {
  const chats = new Map([['claude-code:s1', { cwd: '/w', idle: true, bytes: settings.chat_largest_bytes + 1 }]]);
  const long = job('h1', { input: { arrived: { source_id: 'claude-code:s1' } }, anyone_from: '2026-09-30T09:00:00.000Z' });
  assert.equal(plan({ ...base, chats, open: [long] }).start[0].mode, 'claim');
  assert.equal(plan({ ...base, chats, open: [{ ...long, anyone_from: '2026-09-30T11:00:00.000Z' }] }).left['its chat is too long to resume'], 1);
  const idleSmall = new Map([['claude-code:s1', { cwd: '/w', idle: true, bytes: 10 }]]);
  assert.equal(plan({ ...base, chats: idleSmall, open: [long] }).start[0].mode, 'chat', 'a chat that can be resumed still gets its own work');
});

test('a busy account is sent again on the backoff from DATA, then given up as busy', async () => {
  const waited = [];
  let sent = 0;
  const busy = () => ({ ok: false, headers: new Headers({ 'retry-after': '1' }), json: async () => ({ error: 'The service was busy for a moment; send this again.' }) });
  const call = accountCaller('https://example.invalid', 'k', { backoff_seconds: settings.busy.backoff_seconds, wait: async seconds => { waited.push(seconds); }, send: async () => { sent += 1; return busy(); } });
  await assert.rejects(call('/handoffs/read', {}), error => error.busy === true);
  assert.deepEqual(waited, settings.busy.backoff_seconds);
  assert.equal(sent, settings.busy.backoff_seconds.length + 1);
  const plain = accountCaller('https://example.invalid', 'k', { wait: async () => {}, send: async () => ({ ok: false, headers: new Headers(), json: async () => ({ error: 'no' }) }) });
  await assert.rejects(plain('/x', {}), error => !error.busy);
});

test('a run stopped while the account is busy gives its job back', async () => {
  const { releaseHeld } = await import('../harness/take-open-work.mjs');
  const calls = [];
  const call = async (path, body) => { calls.push([path, body]); return path === '/handoffs/read' ? { handoff: { state: 'taken', taken_by: 'chat-s1', generation: 3 } } : { handoff: { state: 'open' } }; };
  assert.equal(await releaseHeld(call, settings, { handoff_id: 'h1', agent_id: 'chat-s1' }), true);
  assert.deepEqual(calls[1], ['/handoffs/release', { handoff_id: 'h1', agent_id: 'chat-s1', generation: 3, because: settings.words.released_busy }]);
  assert.equal(await releaseHeld(async () => { throw Object.assign(new Error('busy'), { busy: true }); }, settings, { handoff_id: 'h1', agent_id: 'a' }), false);
});

test('the chosen AIs are tried in the person\'s order, and one resting after its usage limit gives way to the next', async () => {
  const { chosenAi, reachedLimit } = await import('../harness/take-open-work.mjs');
  const ordered = { ...settings, ai_order: ['codex', 'claude'], resting: {} };
  assert.equal(chosenAi(ordered, NOW).id, 'codex');
  assert.equal(chosenAi({ ...ordered, resting: { codex: '2026-09-30T12:00:00.000Z' } }, NOW).id, 'claude');
  assert.equal(chosenAi({ ...ordered, resting: { codex: '2026-09-30T09:00:00.000Z' } }, NOW).id, 'codex', 'a rest that is over ends');
  assert.equal(chosenAi({ ...ordered, resting: { codex: '2026-09-30T12:00:00.000Z', claude: '2026-09-30T12:00:00.000Z' } }, NOW).id, 'codex');
  assert.equal(plan({ ...base, settings: { ...ordered, resting: { codex: '2026-09-30T12:00:00.000Z' } }, open: [job('h1')] }).start[0].ai_id, 'claude');
  assert.equal(reachedLimit(settings, "some output\nYou've hit your weekly limit · resets Oct 6"), true);
  assert.equal(reachedLimit(settings, 'The builders stopped: rate limit reached for claude-opus'), false);
});

test('what the person said themselves goes first, newest first, and skips sorting', () => {
  const own = (id, extra = {}) => job(id, { priority: 5, ...extra });
  const first = plan({ ...base, open: [job('h1'), own('h4'), own('h3')] });
  assert.deepEqual(first.ready.map(item => item.handoff_id), ['h4', 'h3', 'h1'], 'the newest of the person\'s words goes first');
  assert.deepEqual(first.start.map(item => item.handoff_id), ['h4']);
  // A job a rule handed at a low priority for a message the person sent is still their words: ahead of older work at
  // the line, and not held for sorting (2026-10-08: a question waited behind 625 older jobs).
  const byRule = job('h6', { priority: 3, input: { arrived: { from_person: true } } });
  const ruled = plan({ ...base, settings: { ...settings, triage: settingsFile.triage }, triaged: new Map(), open: [own('h1'), job('h2'), byRule] });
  assert.deepEqual(ruled.ready.map(item => item.handoff_id), ['h6', 'h1']);
  assert.equal(plan({ ...base, settings: { ...settings, headroom: CLOSED }, open: [own('h3')] }).left['the computer has no headroom now'], 1, 'the person\'s words wait for headroom too');
  const sorted = plan({ ...base, settings: { ...settings, triage: settingsFile.triage }, triaged: new Map(), open: [job('h1'), own('h2')] });
  assert.deepEqual(sorted.start.map(item => item.handoff_id), ['h2']);
  assert.equal(sorted.left['waits for triage'], 1);
});

test('the helper runs one full pass over waiting work at a time, and one more when asked while one runs', async () => {
  const { passer } = await import('../harness/wake-handlers/take-open-work.mjs');
  let runs = 0;
  let release;
  const pass = passer({ run: () => { runs += 1; return new Promise(done => { release = done; }); } });
  const first = pass();
  pass();
  pass();
  await new Promise(done => setTimeout(done, 0));
  assert.equal(runs, 1);
  release();
  await first;
  await new Promise(done => setTimeout(done, 0));
  assert.equal(runs, 2);
  release();
});

test('one full pass reads the open work once for sorting and taking, a page at a time', async () => {
  const folder = tempFolder(join(tmpdir(), 'take-open-work-'));
  const pages = [];
  const call = async (path, body) => {
    if (path === '/handoffs/open-page') { pages.push(body.after); return body.after ? { work: [job('h2')], agents: [{ agent_id: 'second', source_id: 'codex:two', takes_work: true }, { agent_id: 'shared', source_id: 'codex:latest', takes_work: true }], next_after: null } : { work: [job('h1', { to_agent: 'first', input: { arrived: { source_id: 'codex:one' } } })], agents: [{ agent_id: 'first', source_id: 'codex:one', takes_work: true }, { agent_id: 'shared', source_id: 'codex:earlier', takes_work: true }], next_after: 'h1' }; }
    if (path === '/handoffs/read') return { handoff: null };
    return {};
  };
  const listed = await listOpenWork(call);
  assert.deepEqual(listed.work.map(item => item.handoff_id), ['h1', 'h2']);
  assert.deepEqual(listed.agents.map(card => card.agent_id), ['first', 'shared', 'second']);
  assert.equal(listed.agents.find(card => card.agent_id === 'shared').source_id, 'codex:latest');
  assert.deepEqual(pages, [null, 'h1']);
  pages.length = 0;
  await runTriage({ settings: { ...settingsFile, state_folder: folder }, call, computer: 'Mac', ask: async () => null, listed });
  const pass = await runPass({ locate: located, settings: { ...settings, headroom: CLOSED, state_folder: folder }, call, computer: 'Mac', spawnRun: () => {}, now: () => new Date(NOW), listed });
  assert.deepEqual(pass.started, []);
  assert.deepEqual(pages, [], 'sorting and taking read the list the pass already read');
  assert.equal(pass.left['waits for its own chat'], 1, 'the first page source owner remains recognized');
  assert.equal(pass.left['handed to a named agent'], undefined);
  const direct = await runPass({ locate: located, settings: { ...settings, headroom: CLOSED, state_folder: folder }, call, computer: 'Mac', spawnRun: () => {}, now: () => new Date(NOW) });
  assert.deepEqual(pages, [null, 'h1']);
  assert.equal(direct.left['waits for its own chat'], 1, 'direct paging retains the same first page owner');
  assert.equal(direct.left['handed to a named agent'], undefined);
});

test('one announced job is read by its id, never by listing every open job, even when it came from a chat', async () => {
  const folder = tempFolder(join(tmpdir(), 'take-open-work-'));
  const calls = [];
  const fromChat = job('h7', { input: { arrived: { source_id: 'codex:abc' } } });
  const call = async (path, body) => {
    calls.push([path, body]);
    if (path === '/handoffs/read') return { handoff: body.handoff_id === 'h7' ? fromChat : job(body.handoff_id) };
    if (path === '/handoffs/open-page') return { work: [job('h1')], agents: [{ agent_id: 'chat-abc', takes_work: true, source_id: 'codex:abc' }], next_after: body.limit === 1 ? 'h1' : null };
    return {};
  };
  writeFileSync(join(folder, settings.card.file), JSON.stringify({ at: NOW }), { flag: 'w' });
  const run = (onlyHandoffId, knownAgents = null) => runPass({ locate: located, settings: { ...settings, headroom: CLOSED, state_folder: folder }, call, computer: 'Mac', spawnRun: () => {}, now: () => new Date(NOW), onlyHandoffId, knownAgents });
  await run('h3');
  assert.deepEqual(calls.map(([path]) => path), ['/handoffs/read'], 'a job from no chat is one read');
  calls.length = 0;
  await run('h7');
  assert.deepEqual(calls.map(([path, body]) => [path, body.limit ?? null]), [['/handoffs/read', null], ['/handoffs/open-page', 1]], 'a chat job reads one page, for the agent cards');
  calls.length = 0;
  await run('h7', [{ agent_id: 'chat-abc', takes_work: true, source_id: 'codex:abc' }]);
  assert.deepEqual(calls.map(([path]) => path), ['/handoffs/read'], 'cards the caller already holds are not read again');
});

test('the event pass takes a priority-6 job it read by id as the person\'s own work, not "waits for triage"', async () => {
  const folder = tempFolder(join(tmpdir(), 'take-open-work-'));
  const call = async (path, body) => (path === '/handoffs/read' ? { handoff: job(body.handoff_id, { priority: 6 }) } : {});
  const triaged = { ...settings, headroom: OPEN, triage: settingsFile.triage, state_folder: folder };
  const pass = await runPass({ locate: located, settings: triaged, call, computer: 'Mac', spawnRun: () => {}, now: () => new Date(NOW), onlyHandoffId: 'h4' });
  assert.equal(pass.left['waits for triage'], undefined);
});

test('one failed page read is read again, so a dropped connection does not throw away the walk; a busy answer is not waited on twice', async () => {
  const waits = [];
  const wait = seconds => { waits.push(seconds); return Promise.resolve(); };
  let fails = 2;
  const flaky = async () => { if (fails-- > 0) throw new TypeError('fetch failed'); return { work: [], agents: [], next_after: null }; };
  assert.deepEqual(await readPage(flaky, { limit: 50 }, { backoff_seconds: [2, 5, 15], wait }), { work: [], agents: [], next_after: null });
  assert.deepEqual(waits, [2, 5]);
  waits.length = 0;
  const down = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(readPage(down, {}, { backoff_seconds: [1, 2], wait }), /fetch failed/);
  assert.deepEqual(waits, [1, 2]);
  waits.length = 0;
  await assert.rejects(readPage(async () => { throw Object.assign(new Error('busy'), { busy: true }); }, {}, { backoff_seconds: [1], wait }), /busy/);
  assert.deepEqual(waits, []);
  // The whole walk survives one failure on its second page.
  let second = 0;
  const call = async (path, body) => {
    if (body.after && second++ === 0) throw new TypeError('fetch failed');
    return body.after ? { work: [job('h2')], agents: [], next_after: null } : { work: [job('h1')], agents: [], next_after: 'h1' };
  };
  assert.deepEqual((await listOpenWork(call, { backoff_seconds: [0], wait })).work.map(item => item.handoff_id), ['h1', 'h2']);
});

test('an idle account is looked at less and less often, and a pass that did something brings the usual wait back', async () => {
  const { passWait } = await import('../harness/wake-handlers/take-open-work.mjs');
  const wait = passWait({ every_minutes: settingsFile.full_pass_every_minutes, most_minutes: settingsFile.idle_pass_most_minutes });
  const every = settingsFile.full_pass_every_minutes;
  assert.equal(wait.after({ idle: true }), every * 2);
  assert.equal(wait.after({ idle: true }), every * 4);
  for (let pass = 0; pass < 10; pass += 1) wait.after({ idle: true });
  assert.equal(wait.minutes(), settingsFile.idle_pass_most_minutes);
  assert.equal(wait.after({ idle: false }), every, 'a pass that started or sorted something');
});

test('triage names the Claude model by its family alias, never a dated id', () => {
  const haiku = settingsFile.triage.models.find(row => row.id === 'claude-haiku');
  assert.equal(haiku.command[haiku.command.indexOf('--model') + 1], 'haiku');
});


test('the bridge take-open-work.json names ships beside it, so the packaged Mac helper can start it', () => {
  const settings = JSON.parse(readFileSync(new URL('../harness/take-open-work.json', import.meta.url), 'utf8'));
  assert.ok(existsSync(new URL(settings.work_mcp.bridge, new URL('../harness/take-open-work.mjs', import.meta.url))));
});

// Synthetic persisted records exercise the calendar-task owner through the worker. The store holds each record as { type,
// value }; each task tool runs over the records handed to it, and the writes it answers are kept against the store's
// conditional writes (a write whose expected value no longer holds is refused whole), as run-a-task-move.mjs does.
async function jobFixture() {
  const { taskCaller } = await import('../harness/take-open-work.mjs');
  const { takeATask, changeATask } = await import('../../plan-tasks-and-todo-lists/task-moves.mjs');
  const { EventEmitter } = await import('node:events');
  const clone = value => structuredClone(value);
  const KIND = settingsFile.tasks.kind;
  const ID = `${KIND}:synthetic`;
  let time = new Date('2026-11-07T12:00:00.000Z');
  const as = 'ai:take-open-work-fixture';
  const acceptance = { outcome: 'The synthetic artifact contains the requested value', target: { type: 'synthetic-consumer', id: 'synthetic-consumer:artifact' }, rules: [{ id: 'outcome', path: 'content', equals: ['requested value'] }] };
  const held = new Map([[ID, { type: KIND, value: { status: 'To do', description: 'Create a synthetic artifact and read it back', outcome: acceptance.outcome, assignees: [as], sent_by: 'ai:synthetic-sender', priority: 'medium', sent_at: time.toISOString(), acceptance } }]]);
  const receipts = new Map(), calls = [];
  const write = (rows, key) => {
    if (key && receipts.has(key)) return;
    for (const row of rows) {
      const prior = held.get(row.id) ?? null;
      const expected = row.expected ?? null;
      const holds = expected === null ? prior === null : prior?.type === expected.type && JSON.stringify(prior.value) === JSON.stringify(expected.value);
      if (!holds) throw Object.assign(new Error('Changed'), { code: 'original_command_conflict' });
    }
    for (const row of rows) { if (row.value === null) held.delete(row.id); else held.set(row.id, clone({ type: row.type, value: row.value })); }
    if (key) receipts.set(key, true);
  };
  const snapshot = () => [...held].map(([id, record]) => ({ id, type: record.type, value: clone(record.value) }));
  const context = { now: () => time };
  // A task tool run over the records now held, as a caller hands them in; its answered writes are kept.
  const owner = async (fn, input, request = {}) => {
    const answer = await fn({ input: { ...input, records: snapshot() }, task: request }, context);
    if (answer.keep) write(answer.keep);
    return answer;
  };
  const resource = async (address, method, input, key) => {
    calls.push({ address, method, input: clone(input), key });
    if (method === 'records:read') return clone(held.get(input.id)?.value ?? null);
    if (method === 'records:list') return { records: [...held].filter(([, record]) => record.type === input.type && (!input.where || Object.entries(input.where).every(([field, expected]) => record.value[field] === expected))).map(([id, record]) => ({ id, value: clone(record.value) })), next: null };
    if (method === 'records:write') { write(input.records, key); return { written: input.records.length }; }
    if (method === 'tools:run') {
      const receipt = `tool:${key}`;
      if (receipts.has(receipt)) return clone(receipts.get(receipt));
      const fn = input.tool === settingsFile.tasks.take_tool ? takeATask : changeATask;
      const payload = input.tool === settingsFile.tasks.finish_tool ? { ...input.input, action: 'finish' } : input.input;
      const answer = { exit_code: 0, result: await fn({ input: payload, task: { request_key: key } }, context) };
      receipts.set(receipt, clone(answer));
      return answer;
    }
    throw new Error(`Unexpected ${address} ${method}`);
  };
  const task = () => held.get(ID).value;
  const configured = { ...settingsFile, use_ai: 'claude', headroom: OPEN, state_folder: tempFolder(join(tmpdir(), 'synthetic-worker-')), working_folder: tmpdir(), triage: undefined, work_mcp: undefined, retry_unfinished_minutes: [0, 0], tasks: { ...settingsFile.tasks, recovery_after_seconds: 0 } };
  const raw = Object.assign(async () => { throw new Error('Legacy HTTP is forbidden in this fixture'); }, { resource });
  const wrap = () => taskCaller(raw, configured, { now: () => time, computer: 'Fixture' });
  const call = wrap();
  const pass = (spawnRun, more = {}) => runPass({ settings: configured, call, computer: 'Fixture', now: () => time, locate: () => '/synthetic/ai', spawnRun, ...more });
  const child = action => {
    const emitter = new EventEmitter(); emitter.pid = process.pid; emitter.kill = () => {};
    setImmediate(async () => { try { await action?.(); emitter.emit('close', 0); } catch (error) { console.error('Synthetic worker action failed:', error.message); emitter.emit('error', error); emitter.emit('close', 1); } });
    return emitter;
  };
  const finish = () => { held.set('synthetic-consumer:artifact', { type: 'synthetic-consumer', value: { content: 'requested value' } }); return owner(changeATask, { as, id: ID, action: 'finish', taken_at: task().taken_at, result: 'Synthetic artifact was created and read back', check: { target: acceptance.target, outcome: acceptance.outcome, checked_at: time.toISOString(), evidence: [{ ref: 'fixture:synthetic-artifact', observation: 'Readback equals the requested value' }] } }); };
  const move = input => owner(changeATask, { as, id: ID, taken_at: task().taken_at, ...input });
  const resume = () => owner(changeATask, { as, id: ID, action: 'resume', because: 'The retained effects and dependency were reviewed' }, { request_key: 'synthetic-evidence-reviewed' });
  return { held, calls, configured, raw, wrap, pass, child, finish, resume, move, as, task, tick: () => { time = new Date(time.getTime() + 120000); } };
}

test('the account source is data: the kept sign-in, pinned to the Mac, with the account bridge the AI run receives', () => {
  assert.equal(settingsFile.account.credential.from, 'kept sign-in');
  assert.deepEqual(settingsFile.account.pins, ['f596fa0076f6c620']);
  assert.deepEqual(Object.keys(settingsFile.account).sort(), ['credential', 'pins', 'timeout_seconds', 'what_this_is']);
  assert.equal(settingsFile.work_mcp.bridge, './account-mcp-bridge.mjs');
});

// A step's answer shape, as the step's own asks.submit declares it (the same schema the workflow engine checks).
const SUBMIT = { type: 'object', required: ['word'], properties: { word: { type: 'string', enum: ['ready'] } }, additionalProperties: false };
const writeAnswer = (file, value) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, JSON.stringify(value)); };

test('a task run is finished by this computer from its result file: the answer is checked against the submit shape, recorded, the acceptance saved, and the task finished', async () => {
  const f = await jobFixture();
  delete f.task().acceptance; // a step task names no acceptance until its run finishes it
  f.task().asks = { do: 'Answer with the one word ready.', submit: SUBMIT, checks: [] };
  const file = resultFileOf(f.configured, 'calendar-task:synthetic');
  const pass = await f.pass(() => f.child(() => writeAnswer(file, { result: { word: 'ready' }, evidence: 'I answered ready.' })));
  await Promise.all(pass.runs);
  assert.equal(f.task().status, 'Done', f.task().released?.words);
  assert.equal(f.task().result, '{"word":"ready"}');
  assert.deepEqual(f.task().answer, { word: 'ready' });
  assert.deepEqual(f.task().acceptance.rules, [{ id: 'outcome', path: 'answer', required: true }]);
  assert.equal(f.task().check.evidence[0].ref, file);
});

test('a retry after an earlier attempt saved the same acceptance finishes the task, and a different saved acceptance is never replaced', async () => {
  const f = await jobFixture();
  f.task().asks = { do: 'Answer with the one word ready.', submit: SUBMIT, checks: [] };
  f.task().acceptance = { outcome: f.task().outcome, target: { type: settingsFile.tasks.kind, id: 'calendar-task:synthetic' }, rules: [{ id: 'outcome', path: 'answer', required: true }] };
  const file = resultFileOf(f.configured, 'calendar-task:synthetic');
  const pass = await f.pass(() => f.child(() => writeAnswer(file, { result: { word: 'ready' }, evidence: 'Second attempt.' })));
  await Promise.all(pass.runs);
  assert.equal(f.task().status, 'Done', f.task().released?.words);
  const other = await jobFixture();
  other.task().asks = { do: 'Answer with the one word ready.', submit: SUBMIT, checks: [] };
  const otherFile = resultFileOf(other.configured, 'calendar-task:synthetic');
  const refused = await other.pass(() => other.child(() => writeAnswer(otherFile, { result: { word: 'ready' }, evidence: 'x' })));
  await Promise.all(refused.runs);
  assert.notEqual(other.task().status, 'Done');
});

test('a run whose answer breaks the submit shape is given its task back with the reason, never Done', async () => {
  const f = await jobFixture();
  f.task().asks = { do: 'Answer with the one word ready.', submit: SUBMIT, checks: [] };
  const file = resultFileOf(f.configured, 'calendar-task:synthetic');
  const pass = await f.pass(() => f.child(() => writeAnswer(file, { result: { word: 'blue' }, evidence: 'I said blue.' })));
  await Promise.all(pass.runs);
  assert.notEqual(f.task().status, 'Done');
  assert.match(f.task().released.words, /does not match the step's answer shape \(result\.word must be one of "ready"\)/);
  assert.equal(f.task().answer, undefined);
});

test('a run that says its task cannot be done (a null result with evidence) parks it at once with that reason, and no run starts again until the task changes', async () => {
  const f = await jobFixture();
  f.task().asks = { do: 'Answer with the one word ready.', submit: SUBMIT, checks: [] };
  const file = resultFileOf(f.configured, 'calendar-task:synthetic');
  const pass = await f.pass(() => f.child(() => writeAnswer(file, { result: null, evidence: 'accepted-questions is empty, so no idea can pass.' })));
  assert.equal((await Promise.all(pass.runs))[0].finished, false);
  assert.equal(f.task().status, 'Waiting', 'parked after its first run, not given back to To do');
  assert.equal(f.task().continuation.owner, f.as);
  assert.match(f.task().continuation.reason, /cannot be done as it stands: accepted-questions is empty, so no idea can pass\./);
  for (let n = 0; n < f.configured.tasks.max_attempts; n += 1) {
    f.tick();
    assert.equal((await f.pass(() => { throw new Error('A task its AI said cannot be done must not run again unchanged'); })).started.length, 0);
  }
  f.task().source = { evidence: 'fixture:the-run-changed' };
  await f.resume();
  const again = await f.pass(() => f.child(() => writeAnswer(file, { result: { word: 'ready' }, evidence: 'Now it can.' })));
  assert.equal(again.started.length, 1, 'a task resumed after it changed is a new bounded cycle');
  await Promise.all(again.runs);
});

test('a run that writes no readable result file gives its task back with the reason, never Done', async () => {
  const f = await jobFixture();
  f.task().asks = { do: 'Answer with the one word ready.', submit: SUBMIT, checks: [] };
  const pass = await f.pass(() => f.child(() => {}));
  await Promise.all(pass.runs);
  assert.notEqual(f.task().status, 'Done');
  assert.match(f.task().released.words, /wrote no readable result file/);
});

test('task worker leaves a task that names nobody: no run starts and the task stays To do', async () => {
  const f = await jobFixture();
  f.task().assignees = [];
  const pass = await f.pass(() => { throw new Error('A task that names nobody must not start a run'); });
  assert.deepEqual(pass.started, []);
  assert.equal(pass.left['handed to nobody'], 1);
  assert.equal(f.task().status, 'To do');
  // The only write is the taker's own card (kept fresh, card.refresh_minutes); the task is never written.
  assert.equal(f.calls.some(call => call.method === 'records:write' && (call.input?.records ?? []).some(record => !String(record.id).startsWith('ai:'))), false);
});

test('a turn runs as the AI its chat row names, so it takes that AI\'s login; a row that names none is its own AI', () => {
  const turn = (ref, extra = {}) => ({ handoff_id: ref, task: true, state: 'open', status: 'To do', assignees: [], priority: 'medium', sent_at: NOW,
    sent_by: 'person:someone', input: {}, asks: { submit: { type: 'object', required: ['reply'], properties: { reply: { type: 'string' } } } },
    description: 'hello', source: { kind: 'chat', ref }, handed_at: NOW, hold_until: null, ...extra });
  const base = { agents: [], settings: { ...settings, headroom: OPEN }, started: new Map(), headroom: MEASURED, chats: new Map(), agent_id: 'ai:t', computer: 'server', now: NOW };
  for (const row of settings.chats.filter(row => row.turn)) {
    const [job] = plan({ ...base, open: [turn(`${row.source_prefix}new`, { assignees: ['ai:t'] })] }).start;
    if (!job) continue;
    assert.equal(job.ai_id, row.ai ?? row.id, `${row.id} runs as ${row.ai ?? row.id}`);
    if (row.ai) assert.ok(settings.ais.some(ai => ai.id === row.ai), `${row.id} names an AI the ais rows hold`);
  }
  assert.equal(settings.chats.find(row => row.id === 'claude-code').ai, 'claude', 'Claude Code\'s chat runs on the logins kept for claude');
});

test('a named turn and unnamed work wait for their provider reset without consuming another execution', () => {
  const turn = {handoff_id: 'limited-turn', task: true, state: 'open', status: 'To do', assignees: ['ai:t'],
    asks: {submit: {type: 'object', required: ['reply'], properties: {reply: {type: 'string'}}}},
    description: 'Return the requested reply.', source: {kind: 'chat', ref: 'codex:new'}, handed_at: NOW};
  const until = '2026-10-01T10:00:00.000Z';
  const held = {...settings, use_ai: 'codex', resting: {codex: until}};
  const waiting = plan({...base, settings: held, agent_id: 'ai:t', open: [turn, job('h1')]});
  assert.equal(waiting.ready.length, 0);
  assert.equal(waiting.start.length, 0);
  assert.equal(waiting.left['its AI is resting'], 2);
  assert.equal(plan({...base, settings: held, agent_id: 'ai:t', open: [turn], now: until}).start[0].mode, 'turn');
  const next = plan({...base, settings: {...held, ai_order: ['codex', 'claude']}, agent_id: 'ai:t', open: [turn, job('h1')]});
  assert.equal(next.start[0].ai_id, 'claude', 'only the existing chosen alternative takes unnamed work; the named chat stays with its owner');
});

test('a taker with no fresh card publishes it on a pass with nothing to start, then not again until it is due; a failed refresh does not fail the pass', async () => {
  const folder = tempFolder(join(tmpdir(), 'take-open-work-card-'));
  const published = [];
  const logged = [];
  let refuse = false;
  const call = async (path, body) => {
    if (path === '/agents/publish') { if (refuse) throw new Error('store is down'); published.push(body.agent_id); return { agent_id: body.agent_id }; }
    if (path === '/handoffs/read') return { handoff: job(body.handoff_id) };
    return {};
  };
  let at = Date.parse(NOW);
  const pass = () => runPass({ locate: located, settings: { ...settings, headroom: CLOSED, state_folder: folder }, call, computer: 'Mac', spawnRun: () => {}, now: () => new Date(at), onlyHandoffId: 'h3', log: line => logged.push(line) });
  await pass();
  assert.equal(published.length, 1, 'no card yet: it is published although nothing starts');
  at += (settings.card.refresh_minutes - 1) * 60_000;
  await pass();
  assert.equal(published.length, 1, 'a fresh card is not published again');
  at += 2 * 60_000;
  refuse = true;
  await pass();
  assert.equal(published.length, 1);
  assert.equal(logged.filter(line => line.did === 'card not published').length, 1, 'a failed refresh is said, and the pass goes on');
  refuse = false;
  await pass();
  assert.equal(published.length, 2, 'the next pass publishes it');
});

test('task worker claims through shared action and recognizes persisted checked completion', async () => {
  const f = await jobFixture(); let artifact;
  const pass = await f.pass(() => f.child(async () => { artifact = 'requested value'; assert.equal(artifact, 'requested value'); await f.finish(); }));
  assert.deepEqual(pass.started, ['calendar-task:synthetic']);
  assert.equal((await Promise.all(pass.runs))[0].finished, true);
  assert.equal(f.task().status, 'Done');
  assert.ok(f.task().check.evidence.length);
});

test('task watcher stops an old executor after same-AI claim replacement and preserves producer input', async () => {
  const { EventEmitter } = await import('node:events');
  const f = await jobFixture();
  f.task().input = { card_id: 'fixture:card', because: 'The original reason' };
  f.configured.busy = { ...f.configured.busy, check_every_seconds: 0.001 };
  const listed = await f.wrap()('/handoffs/read', { handoff_id: 'calendar-task:synthetic' });
  assert.deepEqual(listed.handoff.input, { card_id: 'fixture:card', because: 'The original reason' });
  let stopped = false;
  const child = new EventEmitter(); child.pid = process.pid;
  child.kill = () => { stopped = true; setImmediate(() => child.emit('close', 1)); };
  const pass = await f.pass(() => child);
  const replacement = { ...f.task(), taken_at: '2026-11-08T01:00:00.000Z' };
  f.held.set('calendar-task:synthetic', { type: 'calendar-task', value: replacement });
  const fallback = setTimeout(() => child.emit('close', 1), 200);
  try { await Promise.all(pass.runs); } finally { clearTimeout(fallback); }
  assert.equal(stopped, true);
  assert.equal(f.task().taken_at, replacement.taken_at, 'the ended old executor does not release the new claim');
});

test('two task workers racing the same record start one process total', async () => {
  const f = await jobFixture(); let starts = 0;
  const spawn = () => { starts += 1; return f.child(() => f.finish()); };
  const passes = await Promise.all([f.pass(spawn), f.pass(spawn, { settings: { ...f.configured, state_folder: tempFolder(join(tmpdir(), 'synthetic-racing-worker-')) } })]);
  await Promise.all(passes.flatMap(pass => pass.runs)); assert.equal(starts, 1);
});

test('task unfinished exits keep bounded continuation and park for review at the declared attempt limit', async () => {
  const f = await jobFixture();
  for (let attempt = 0; attempt < f.configured.tasks.max_attempts; attempt += 1) {
    const pass = await f.pass(() => f.child());
    assert.equal(pass.started.length, 1, `attempt ${attempt + 1}`);
    assert.equal((await Promise.all(pass.runs))[0].finished, false);
    const job = f.task();
    assert.equal(job.status, attempt + 1 === f.configured.tasks.max_attempts ? 'Waiting' : 'To do'); assert.equal(job.continuation.owner, f.as);
    assert.ok(job.continuation.action && job.continuation.reason && job.continuation.after); f.tick();
  }
  assert.equal((await f.pass(() => { throw new Error('Review is required before another executor starts'); })).started.length, 0);
  assert.equal(f.held.size, 2, 'same task and canonical AI card before the consumer exists, no follow-up queue');
  f.task().source = { evidence: 'fixture:new-evidence-after-review' };
  await f.resume();
  const reviewed = await f.pass(() => f.child(() => f.finish()));
  assert.equal(reviewed.started.length, 1, 'an explicit reviewed resume is a new bounded execution cycle');
  assert.equal((await Promise.all(reviewed.runs))[0].finished, true);
});

test('an explicit reviewed resume starts a fresh bounded cycle without changing the requested work', async () => {
  const f = await jobFixture();
  for (let n = 0; n < f.configured.tasks.max_attempts; n += 1) {
    const pass = await f.pass(() => f.child()); await Promise.all(pass.runs);
  }
  assert.equal(f.task().status, 'Waiting');
  f.tick(); await f.resume();
  const resumed = await f.pass(() => f.child(() => f.finish()));
  await Promise.all(resumed.runs);
  assert.deepEqual(resumed.started, ['calendar-task:synthetic']);
  assert.equal(f.task().status, 'Done');
});

test('task late take reply is recovered with the original key before another process starts', async () => {
  const f = await jobFixture(); const original = f.raw.resource; let lose = true;
  f.raw.resource = async (...args) => { const result = await original(...args); if (args[1] === 'tools:run' && args[2].tool === settingsFile.tasks.take_tool && lose) { lose = false; throw new Error('Synthetic transport lost reply'); } return result; };
  const call = f.wrap();
  const first = await f.pass(() => { throw new Error('Uncertain claim must not start'); }, { call });
  assert.equal(first.started.length, 0);
  assert.equal(startedRecords(f.configured.state_folder).all().get('calendar-task:synthetic').claim_pending, true);
  const next = await f.pass(() => f.child(() => f.finish()), { call }); await Promise.all(next.runs);
  const takes = f.calls.filter(row => row.method === 'tools:run' && row.input.tool === settingsFile.tasks.take_tool);
  assert.equal(takes[0].key, takes[1].key);
  assert.equal(startedRecords(f.configured.state_folder).all().get('calendar-task:synthetic').claim_pending ?? false, false);
});

test('task blocked work resumes by its shared action only when its continuation is due', async () => {
  const f = await jobFixture();
  Object.assign(f.task(), { status: 'Waiting', taken_by: f.as, taken_at: '2026-11-07T12:00:00.000Z', continuation: { owner: f.as, action: 'Read synthetic dependency', after: '2026-11-07T12:01:00.000Z', reason: 'Waiting for fixture' } });
  assert.equal((await f.pass(() => { throw new Error('Too early'); })).started.length, 0); f.tick();
  const pass = await f.pass(() => f.child(() => f.finish())); await Promise.all(pass.runs);
  assert.equal(pass.started.length, 1); assert.ok(f.calls.some(row => row.input?.input?.action === 'resume'));
});

test('addressed MCP carrier protects the key and keeps request identity on busy retry', async () => {
  const requests = []; let attempt = 0;
  const call = accountCaller('https://synthetic.invalid', 'synthetic-private-key', { backoff_seconds: [0], wait: async () => {}, send: async (url, options) => {
    requests.push({ url, ...options });
    if (!attempt++) return new Response(JSON.stringify({ error: 'busy' }), { status: 503, headers: { 'retry-after': '0' } });
    return Response.json({ result: { content: [{ type: 'text', text: JSON.stringify({ records: [], next: null }) }] } });
  } });
  assert.deepEqual(await call.resource('@own-records', 'records:list', { type: 'calendar-task' }, 'synthetic-stable-key'), { records: [], next: null });
  assert.equal(requests.length, 2); assert.equal(requests[0].url, 'https://synthetic.invalid/mcp');
  assert.equal(requests[0].body, requests[1].body); assert.ok(!requests[0].body.includes('synthetic-private-key'));
});


test('task self-release cannot bypass the executor attempt bound', async () => {
  const f = await jobFixture(); let starts = 0;
  for (let attempt = 0; attempt < f.configured.tasks.max_attempts + 2; attempt += 1) {
    const pass = await f.pass(() => { starts += 1; return f.child(() => f.move({ action: 'release', because: 'Synthetic child has partial effects; inspect first', continuation: { owner: f.as, action: 'Inspect existing synthetic effect before remaining work', after: '2026-11-07T12:20:00.000Z', reason: 'Synthetic partial outcome' } })); });
    await Promise.all(pass.runs); f.tick();
    // Make the continuation due without changing the job contract.
    const current = f.task();
    if (current.continuation) current.continuation.after = '2026-11-07T12:00:00.000Z';
  }
  assert.equal(starts, f.configured.tasks.max_attempts);
  assert.equal(f.task().status, 'Waiting');
});

test('task asynchronous tool claims are read to completion before the child starts', async () => {
  const f = await jobFixture(); const original = f.raw.resource; let pending, reads = 0;
  f.raw.resource = async (address, method, input, key) => {
    if (method === 'tools:run' && input.tool === settingsFile.tasks.take_tool) { pending = await original(address, method, input, key); return { task_id: 'synthetic-task', state: 'working' }; }
    if (method === 'tools:read') { reads += 1; return { task_id: 'synthetic-task', state: 'completed', output: pending.result }; }
    return original(address, method, input, key);
  };
  const pass = await f.pass(() => { assert.equal(reads, 1); return f.child(() => f.finish()); }, { call: f.wrap() });
  assert.equal((await Promise.all(pass.runs))[0].finished, true);
});

for (const source of ['wf-step-answered', 'workflow-step-answered']) {
  test(`a ${source} worker carries its exact claimed task and parent without borrowing the starter identity`, async () => {
    const f = await jobFixture();
    f.configured.tasks_store = 'synthetic-task-store';
    const run = source === 'wf-step-answered' ? '/synthetic/wf/runs/one-workflow_proof' : { run: 'synthetic-engine-run' };
    Object.assign(f.task(), { workflow: 'workflow:proof', told_as: { source, payload: { run, workflow: 'workflow:proof', step: 'answer' } } });
    let launched;
    const pass = await f.pass((program, args, options) => {
      launched = JSON.parse(options.env[settingsFile.tasks.execution_context.environment]);
      const receipt = JSON.parse(readFileSync(launched.receipt, 'utf8'));
      assert.equal(receipt.request_key, launched.request_key);
      assert.equal(receipt.taken_at, f.task().taken_at);
      assert.equal(receipt.agent_id, f.as);
      assert.equal(receipt.workflow_context.run, typeof run === 'string' ? run : run.run);
      assert.equal(receipt.workflow_context.step, 'answer');
      assert.equal(receipt.workflow_context.store, 'synthetic-task-store');
      const prompt = args.find(arg => arg.includes('This computer has taken calendar-task'));
      assert.ok(prompt.includes(`at ${f.task().taken_at}`), 'the actual command receives the exact claim timestamp');
      assert.ok(!prompt.includes('{taken_at}'));
      assert.equal(options.env.WF_ACTOR, process.env.WF_ACTOR, 'no parent actor is fabricated');
      return f.child(() => f.finish());
    });
    assert.equal((await Promise.all(pass.runs))[0].finished, true);
    assert.ok(launched.request_key);
  });
}

test('an unrelated spawned task never inherits another task admission reference', async () => {
  const f = await jobFixture();
  const variable = settingsFile.tasks.execution_context.environment;
  const previous = process.env[variable];
  process.env[variable] = JSON.stringify({ receipt: '/synthetic/unrelated', request_key: 'wrong-claim' });
  try {
    const pass = await f.pass((program, args, options) => {
      assert.equal(options.env[variable], undefined);
      return f.child(() => f.finish());
    });
    assert.equal((await Promise.all(pass.runs))[0].finished, true);
  } finally {
    if (previous === undefined) delete process.env[variable]; else process.env[variable] = previous;
  }
});


test('task local receipts keep distinct colon and underscore ids distinct', () => {
  const records = startedRecords(tempFolder(join(tmpdir(), 'synthetic-distinct-ids-')));
  assert.equal(records.claim({ handoff_id: 'calendar-task:sample:one', started_at: NOW }), true);
  assert.equal(records.claim({ handoff_id: 'calendar-task:sample_one', started_at: NOW }), true);
  assert.equal(records.all().size, 2);
});


test('task unavailable final read retains exact claim recovery before the next backlog read', async () => {
  const f = await jobFixture(); f.configured.page_retry = { backoff_seconds: [] }; const original = f.raw.resource;
  let failJobRead = false, failBacklog = false;
  f.raw.resource = async (address, method, input, key) => {
    if (method === 'records:read' && input.id === 'calendar-task:synthetic' && failJobRead) throw new Error('Synthetic final read transport unavailable');
    if (method === 'records:list' && failBacklog) throw new Error('Synthetic backlog unavailable');
    return original(address, method, input, key);
  };
  const call = f.wrap();
  const first = await f.pass(() => f.child(() => { failJobRead = true; }), { call });
  const result = (await Promise.all(first.runs))[0];
  assert.equal(result.finished, false);
  assert.equal(result.released, false);
  const receipt = startedRecords(f.configured.state_folder).all().get('calendar-task:synthetic');
  assert.ok(receipt.ended_at);
  assert.equal(receipt.final_read_pending, true);
  assert.equal(receipt.release_pending, true);
  assert.equal(f.task().status, 'In progress');
  const originalTakenAt = receipt.taken_at;
  failJobRead = false; failBacklog = true;
  await assert.rejects(f.pass(() => { throw new Error('Recovery must not spawn another child'); }, { call }), /Synthetic backlog unavailable/);
  const recovered = f.task();
  assert.equal(recovered.status, 'To do');
  assert.equal(recovered.released_taken_at, originalTakenAt);
  assert.equal(recovered.continuation.owner, f.as);
  const updated = startedRecords(f.configured.state_folder).all().get('calendar-task:synthetic');
  assert.equal(updated.release_pending, false);
  assert.equal(updated.final_read_pending, false);
});


for (const previous of ['release pending', 'worker disappeared']) {
  test(`the full helper pass recovers ${previous} before a failed backlog read`, async () => {
    const f = await jobFixture();
    f.configured.page_retry = { backoff_seconds: [] };
    const takenAt = '2026-11-07T11:00:00.000Z';
    f.held.set(f.as, { type: 'ai', value: { label: 'Fixture worker' } });
    Object.assign(f.task(), { status: 'In progress', taken_by: f.as, taken_at: takenAt });
    const receipts = startedRecords(f.configured.state_folder);
    receipts.claim({ handoff_id: 'calendar-task:synthetic', mode: 'claim', agent_id: f.as,
      started_at: takenAt, taken_at: takenAt, executor_starts: 1,
      ...(previous === 'release pending' ? { ended_at: '2026-11-07T11:01:00.000Z', release_pending: true } : {}) });
    const original = f.raw.resource;
    let readBacklog = false;
    f.raw.resource = async (address, method, input, key) => {
      if (method === 'records:list') {
        readBacklog = true;
        assert.equal(f.task().status, 'To do', 'the original claim is released before the first backlog page');
        throw new Error('Synthetic backlog unavailable');
      }
      return original(address, method, input, key);
    };
    await assert.rejects(takeOpenWorkPass({ settings: f.configured, call: f.wrap(), computer: 'Fixture', now: () => new Date('2026-11-07T12:00:00.000Z') }), /Synthetic backlog unavailable/);
    assert.equal(readBacklog, true);
    assert.equal(f.task().released_taken_at, takenAt);
    assert.equal(f.task().continuation.owner, f.as);
    assert.equal(receipts.all().get('calendar-task:synthetic').release_pending, false);
  });
}

for (const status of ['Done', 'Not needed']) {
  test(`the full helper pass keeps ${status} work unchanged when reconciling an old receipt`, async () => {
    const f = await jobFixture();
    f.configured.page_retry = { backoff_seconds: [] };
    Object.assign(f.task(), { status, taken_by: f.as, taken_at: '2026-11-07T11:00:00.000Z' });
    const before = structuredClone(f.task());
    startedRecords(f.configured.state_folder).claim({ handoff_id: 'calendar-task:synthetic', mode: 'claim', agent_id: f.as,
      started_at: '2026-11-07T11:00:00.000Z', taken_at: '2026-11-07T11:00:00.000Z', release_pending: true });
    const original = f.raw.resource;
    f.raw.resource = async (address, method, input, key) => {
      if (method === 'records:list') throw new Error('Synthetic backlog unavailable');
      return original(address, method, input, key);
    };
    await assert.rejects(takeOpenWorkPass({ settings: f.configured, call: f.wrap(), computer: 'Fixture' }), /Synthetic backlog unavailable/);
    assert.deepEqual(f.task(), before);
    assert.equal(f.calls.filter(row => row.method === 'tools:run').length, 0);
  });
}

test('task recovery never borrows a newer same-AI claim timestamp when its original fence is missing', async () => {
  const current = { state: 'taken', taken_by: 'ai:synthetic-worker', taken_at: '2026-11-07T13:00:00.000Z' };
  const calls = [];
  const call = Object.assign(async (path, body) => { calls.push({ path, body }); return { handoff: current }; }, { tasks: true });
  const unknown = { handoff_id: 'calendar-task:synthetic', agent_id: current.taken_by };
  assert.equal(await releaseHeld(call, settingsFile, unknown), false);
  assert.equal(calls.length, 0, 'unknown original ownership stays pending without adopting current ownership');
  assert.equal(await releaseHeld(call, settingsFile, { ...unknown, taken_at: '2026-11-07T12:00:00.000Z' }), true);
  assert.equal(calls.filter(row => row.path === '/handoffs/release').length, 0, 'a known newer claim is left untouched');
});

test('task recovery preserves pending state on incomplete current readback and releases only its exact claim', async () => {
  const original = { handoff_id: 'calendar-task:synthetic', agent_id: 'ai:synthetic-worker', taken_at: '2026-11-07T12:00:00.000Z' };
  let answer; const releases = [];
  const call = Object.assign(async (path, body) => { if (path === '/handoffs/release') { releases.push(body); return {}; } return answer; }, { tasks: true });
  for (const unknown of [undefined, {}, { handoff: undefined }, { handoff: {} }, { handoff: { state: 'unavailable' } }, { handoff: { state: 'taken', taken_by: original.agent_id } }, { handoff: { state: 'taken', taken_at: original.taken_at } }]) {
    answer = unknown;
    assert.equal(await releaseHeld(call, settingsFile, original), false);
    assert.equal(releases.length, 0);
  }
  answer = { handoff: { state: 'taken', taken_by: original.agent_id, taken_at: original.taken_at } };
  assert.equal(await releaseHeld(call, settingsFile, original), true);
  assert.equal(releases.length, 1);
  assert.equal(releases[0].taken_at, original.taken_at);
});


test('task missing original recovery fence stays pending across a pass without adopting a newer same-AI take', async () => {
  const f = await jobFixture();
  const current = f.task();
  Object.assign(current, { status: 'In progress', taken_by: f.as, taken_at: '2026-11-07T12:00:00.000Z' });
  const local = startedRecords(f.configured.state_folder);
  local.claim({ handoff_id: 'calendar-task:synthetic', mode: 'claim', agent_id: f.as, started_at: '2026-11-07T11:00:00.000Z', ended_at: '2026-11-07T11:01:00.000Z', executor_starts: 1, release_pending: true });
  const pass = await f.pass(() => { throw new Error('Unresolved recovery cannot start another executor'); });
  assert.equal(pass.started.length, 0);
  const retained = local.all().get('calendar-task:synthetic');
  assert.equal(retained.release_pending, true);
  assert.equal(retained.taken_at, undefined);
  assert.equal(current.status, 'In progress');
  assert.equal(current.taken_at, '2026-11-07T12:00:00.000Z');
  assert.equal(f.calls.filter(row => row.method === 'tools:run').length, 0);
});

test('an AI row may name its own environment, which the job it starts carries (Codex reads its settings from CODEX_HOME)', () => {
  const codex = { id: 'codex', label: 'Codex', command: ['codex', 'exec', '{prompt}'], env: { CODEX_HOME: '/home/someone/.codex' } };
  const scoped = { ...settings, use_ai: 'codex', ais: [codex], headroom: OPEN, tasks: { ...settings.tasks, take_unassigned_when: [{}] } };
  const open = [job('t1', { task: true, assignees: [], priority: 'medium', sent_at: NOW, sent_by: 'ai:sender' })];
  assert.deepEqual(plan({ ...base, agent_id: 'ai:take-open-work-mac', open, settings: scoped }).start[0].env, { CODEX_HOME: '/home/someone/.codex' });
  assert.equal(plan({ ...base, agent_id: 'ai:take-open-work-mac', open, settings: { ...scoped, ais: [{ ...codex, env: undefined }] } }).start[0].env, undefined);
  assert.throws(() => envOf({ id: 'x', env: { A: 1 } }), /names an env that is not names to text/);
});
