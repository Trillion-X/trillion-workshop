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
  assert.equal(left['one run starts per pass'], 2);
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

test('the pure plan respects a zero concurrency limit', () => {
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
  assert.deepEqual(left, { 'one run starts per pass': 1, 'already started here': 1, 'handed to a named agent': 1, 'being worked on': 1, 'something is in the way': 1, 'waits for other work': 1 });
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
  assert.deepEqual(left, { 'one run starts per pass': 2, 'handed to a named agent': 3, 'handed to nobody': 1 });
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
  assert.deepEqual(left, { 'its chat is still live': 3, 'one run starts per pass': 1 });
  // Once the live chat stops writing for chat_idle_minutes, its step is taken.
  chatFile('0a95cb9afc5c', here.chat_idle_minutes + 1);
  assert.equal(liveActorChats(here, new Set(['ai:claude-code-0a95cb9afc5c-on-mac']), nowMs).size, 0);
  assert.throws(() => actedFor({ tasks: { acts_for: [{ id: 'a', its_chat: {} }] } }, step('s', 'a')), /its_chat/);
});

test('a task whose step names checks is left before any claim, assigned or not, so no AI run is spent on an answer the finish would refuse', () => {
  const me = 'ai:take-open-work-mac';
  const checked = { do: 'Plant the seed.', submit: { type: 'object' }, checks: ['The root task id is given.'] };
  const open = [stepTask('s1', { assignees: [me], asks: checked }), stepTask('s2', { assignees: [me], asks: { ...checked, checks: [] } })];
  const { start, left } = plan({ ...base, agent_id: me, open, settings: { ...settings, headroom: OPEN } });
  assert.deepEqual(start.map(item => item.handoff_id), ['s2']);
  assert.deepEqual(left, { 'the task names checks, which this computer does not evaluate': 1 });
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




test('when every chosen AI rests, the card says so and the first is not silently picked', () => {
  const rested = { ...settings, ai_order: ['codex', 'claude'], resting: { codex: '2026-09-30T12:00:00.000Z', claude: '2026-09-30T13:00:00.000Z' }, resting_because: { codex: 'a', claude: 'b' } };
  const card = takerCard(rested, 'Mac', NOW);
  assert.equal(card.capacity.all_resting, true);
  assert.match(card.description, /Every chosen AI is resting/);
  assert.match(card.description, /Codex resting until 2026-09-30T12:00:00.000Z because a/);
  assert.equal(takerCard({ ...rested, resting: { codex: rested.resting.codex } }, 'Mac', NOW).capacity.all_resting, false);
  assert.equal(takerCard({ ...rested, resting: {} }, 'Mac', NOW).capacity.resting, undefined);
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

test('the ordinary open-work listing preserves first-page ownership and deduplicates agent rows', async () => {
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







test('task local receipts keep distinct colon and underscore ids distinct', () => {
  const records = startedRecords(tempFolder(join(tmpdir(), 'synthetic-distinct-ids-')));
  assert.equal(records.claim({ handoff_id: 'calendar-task:sample:one', started_at: NOW }), true);
  assert.equal(records.claim({ handoff_id: 'calendar-task:sample_one', started_at: NOW }), true);
  assert.equal(records.all().size, 2);
});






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



test('an AI row may name its own environment, which the job it starts carries (Codex reads its settings from CODEX_HOME)', () => {
  const codex = { id: 'codex', label: 'Codex', command: ['codex', 'exec', '{prompt}'], env: { CODEX_HOME: '/home/someone/.codex' } };
  const scoped = { ...settings, use_ai: 'codex', ais: [codex], headroom: OPEN, tasks: { ...settings.tasks, take_unassigned_when: [{}] } };
  const open = [job('t1', { task: true, assignees: [], priority: 'medium', sent_at: NOW, sent_by: 'ai:sender' })];
  assert.deepEqual(plan({ ...base, agent_id: 'ai:take-open-work-mac', open, settings: scoped }).start[0].env, { CODEX_HOME: '/home/someone/.codex' });
  assert.equal(plan({ ...base, agent_id: 'ai:take-open-work-mac', open, settings: { ...scoped, ais: [{ ...codex, env: undefined }] } }).start[0].env, undefined);
  assert.throws(() => envOf({ id: 'x', env: { A: 1 } }), /names an env that is not names to text/);
});

// The former positive automatic-worker fixtures remain in Git history. Their task-owner
// acceptance and concurrency contracts are not revoked; the retired runner must not enact them.
test('retired pass cannot claim, finish, spawn or alter existing historical task receipts', async () => {
  const f = await jobFixture();
  Object.assign(f.task(), { status: 'In progress', taken_by: f.as, taken_at: NOW });
  const receipts = startedRecords(f.configured.state_folder);
  receipts.claim({ handoff_id: 'calendar-task:synthetic', mode: 'claim', agent_id: f.as,
    started_at: NOW, taken_at: NOW, release_pending: true });
  const beforeTask = structuredClone(f.task());
  const beforeReceipt = structuredClone(receipts.all().get('calendar-task:synthetic'));
  let starts = 0;
  await assert.rejects(f.pass(() => { starts += 1; }), /Dedicated task taker retired/);
  await assert.rejects(takeOpenWorkPass({ settings: f.configured, call: f.wrap(), computer: 'Fixture' }), /Dedicated task taker retired/);
  await assert.rejects(runTriage({ settings: f.configured, call: f.wrap(), computer: 'Fixture' }), /Dedicated task taker retired/);
  assert.equal(starts, 0);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.task(), beforeTask);
  assert.deepEqual(receipts.all().get('calendar-task:synthetic'), beforeReceipt);
});
