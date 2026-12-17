// harness/take-open-work.mjs
//
// Purpose
//   Part of the Trillion helper on a person's own computer (a client program like carry-connections.mjs, extension/ and
//   ios/, never part of the hosted service). Work handed to "whichever of my AIs takes it first" waits on the account
//   until an AI takes it; Trillion runs no agent of its own, so this gets it done by the AI the person chose:
//     - work handed to nobody in particular is claimed by id for this computer's agent card, then the chosen AI runs
//       headless with a prompt telling it to take that exact task, do it, and finish it;
//     - work that came from one of the person's chats stays with that chat (only that chat's agent may take it), so
//       when that chat is idle on this computer it is resumed headless with a prompt to take, do and finish it.
//   Two layers: plan() is pure (open work, agent cards, settings, the computer's measured headroom → what to start now), and the runner
//   (runPass) reads the account, claims, spawns and records.
//   Programs: a command's first word is found by resolveProgram() before anything is claimed or started, because the Mac
//   app starts this helper under launchd with a short PATH (/usr/bin:/bin:/usr/sbin:/sbin) where an AI's program (codex,
//   claude) is usually not. It is looked for on this PATH, then in the folders take-open-work.json program_paths names,
//   then by the person's login shell. The same finding serves the taker, its chats and the sorting step (triage).
//
//   Helper seam: export default takeOpenWork({ afterRuns }), one full pass that returns once the runs are started.
//   Standalone: node harness/take-open-work.mjs --once
//               (every account call goes through the source `account.credential` names, pinned: account-call.mjs)
//               one pass that waits for the runs it started to end, printing one JSON line per thing that happened.
//
// Non-negotiable invariants
//   1. Never start a task twice: a task's local record (<state>/started/<handoff_id>.json) is created exclusively before
//      anything runs, a task with a record is never planned again, and the account's take-by-id is the claim.
//   2. A run starts only while the computer has headroom, measured at the pass: the load average of the last minute per
//      core below headroom.most_load_per_core and free memory at least headroom.least_free_memory_bytes (settings, the
//      computer's row overrides them). A pass admits, one at a time and synchronously, every run the measured headroom
//      holds at the cost of a run learned from the load (footprintAfter: the rise of the 1-minute load per run started,
//      a percentile of its samples), counting too every run started too recently for the load to show it, and none
//      while the system's memory pressure is above the levels headroom.start_at_memory_pressure names. No count caps it. What the person said themselves goes first, newest first. What
//      they said themselves is decided by src/own-work.mjs: an arrival from the person, or a priority at or above
//      src/inbound-words.json from_person, whatever priority the rule that handed it gave it.
//   2a. A workflow step (a task whose id starts with tasks.step_task_prefix) that carries no asks is never started: no AI
//      can do a step its workflow gave no instruction, inputs or answer shape. It is left for its workflow's owner, and
//      logged once (unaskedStep; Dec 2 2026: plant-the-seed steps without asks spent up to 80k tokens a try).
//   3. A chat's work goes only to that same chat, resumed only when it has been idle chat_idle_minutes and its transcript
//      is at most chat_largest_bytes (a longer chat costs more to resume than the task is worth), one run per chat at a
//      time; a chat with a published agent card takes its own work and is left alone.
//   4. No AI, chat app or product is named in this file: commands, prompts, limits and words are DATA in
//      take-open-work.json. A kept key (the keychain source) is read at each call and sent only in the Authorization header.
//   5. Before a claim, the exact Trillion MCP bridge the AI will receive must initialize successfully. A run that ends
//      without finishing its claimed task gives it back immediately with the log and exit code, never silently.
//   6. One announced task costs one read by its id (and one page of open work for the agent cards when the caller has
//      none), never a listing of every open task.
//   7. A program that is installed nowhere Trillion looks is a wall, never a crash: no task is claimed or taken for the AI
//      that needs it, the AI's taker card line says "<program> is not installed where Trillion looks (<folders tried>)"
//      (words.program_missing_trouble), and the next of the person's AIs whose program is installed runs instead. A chat
//      whose AI's program is missing waits (its work is left, not claimed). The card clears when the program is found.
//   8. A pass over a store that keeps the tasks as rows reads only the tasks this worker may act on, filtered by the store
//      (tasksThisWorkerMayTake, the one statement of who plan() takes work for): the tasks that name its id as an assignee,
//      the tasks that name an actor this computer acts for (tasks.acts_for: the chats, programs and person on it), the ones
//      it holds (taken_by, or a continuation it owns), the turns that name nobody, and the tasks that name nobody and fit a
//      shape of tasks.take_unassigned_when. A pass costs reads in proportion to those tasks, never to the
//      thousands handed to other agents or to nobody, and plan() still decides each one it is given. The shapes name
//      stored fields of a task, since the store filters on what it keeps.
//
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { accessSync, closeSync, constants, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism, freemem, homedir, hostname, loadavg } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { aiOrder, chosenAi as chosenAiOnThisComputer, computerSettings } from './chosen-ai.mjs';
import { isOwnWork, takingOrder } from '../src/own-work.mjs';
import { accountWithWord, operationCaller } from './account-call.mjs';

// The account as this computer's settings name it: the command's brand placeholder filled from the marks word the settings keep.
export const accountOfSettings = settings => ({ ...accountWithWord(settings.account, settings.trillion_marks_as), vault: settings.vault });
import { runTaskMove, stateOfWord, tasksIn, toolsHere, wordsOfStates } from '../../plan-tasks-and-todo-lists/run-a-task-move.mjs';
import { consumerProgress, moveFor, requestedOutcome, seeWhoCanTakeWork, taskHasStop } from '../../plan-tasks-and-todo-lists/task-moves.mjs';
import { answerIssue, uncheckable, UnsupportedSchema } from './answer-shape.mjs';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { acquireAiAuth, loginsOf, restingLogins } from './ai-auth.mjs';
import { keptReader, pooledReaders, sqlReader } from '../../run-sql-in-my-database/do-work/sql-reader.mjs';

const fill = (template, values) => String(template ?? '').replace(/\{(\w+)\}/g, (whole, name) => (Object.hasOwn(values, name) ? String(values[name]) : whole));
// The value at a dotted path of a task ('told_as.source', 'asks.submit'), or undefined.
const valueAt = (item, path) => String(path).split('.').reduce((at, key) => (at && typeof at === 'object' ? at[key] : undefined), item);
const holdsSomething = value => value !== undefined && value !== null && value !== ''
  && !(Array.isArray(value) && value.length === 0) && !(typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0);
/**
 * Whether a task that names nobody is one this computer takes: it fits one of the shapes this computer declares in
 * settings.tasks.take_unassigned_when. A shape is { path: wanted }, each path a dotted field of the task (a details field
 * such as told_as.source, for or asks.submit): wanted is the list of values the task may hold there, true (it holds
 * something) or false (it holds nothing: absent, null or empty). A task fits a shape when every path holds; an empty shape
 * fits every task, and an empty list fits none, so a computer takes no unassigned task until its own input names a shape.
 * Two computers whose shapes fit the same task race for it, and the shared take's conditional write lets one win. Pure.
 */
export function takesUnassigned(item, shapes = []) {
  if (!Array.isArray(shapes)) throw new Error('tasks.take_unassigned_when must be a list of task shapes.');
  return shapes.some(shape => Object.entries(shape ?? {}).every(([path, wanted]) => {
    if (!Array.isArray(wanted) && typeof wanted !== 'boolean') throw new Error(`tasks.take_unassigned_when: ${path} must be a list of values, true or false.`);
    const value = valueAt(item, path);
    return Array.isArray(wanted) ? wanted.includes(value) : wanted === holdsSomething(value);
  }));
}
/**
 * The actors this computer acts for (settings.tasks.acts_for), each one alternative: { id } is one actor (a program's own
 * name, or the person whose engine runs here), { id_ends_with } every actor whose id ends so (the chats and programs on this
 * computer, ai:<who>-on-<computer> as the shell command of tools/use-your-tools-from-a-shell names them), and an optional
 * `when`, a task shape as take_unassigned_when reads one (takesUnassigned), keeps the row to the tasks that fit it (the
 * waiting steps of workflow runs, say, and not every task handed between chats). A row's optional `its_chat`
 * ({ from_id: a pattern whose groups `chat` and `session` are a `chats` row id and the end of its session id }) holds the
 * row only while the actor's own chat is gone or stalled (liveActorChats): a chat still working its own steps is never
 * taken from. A task addressed to one of them is this computer's to take: its taker takes it acting for that actor (the
 * shared take's acting_for, kept on the task as taken_for), and its chosen AI does it. A waiting workflow step is addressed
 * to the actor that started its run, so the computer that actor is on takes it. Pure.
 */
export function actsForRows(settings) {
  const rows = settings.tasks?.acts_for ?? [];
  if (!Array.isArray(rows)) throw new Error('tasks.acts_for must be a list of { id } or { id_ends_with }, each with an optional when and its_chat.');
  return rows.map(row => {
    const named = Object.keys(row ?? {}).filter(key => key !== 'when' && key !== 'its_chat');
    const value = row?.[named[0]];
    if (named.length !== 1 || !['id', 'id_ends_with'].includes(named[0]) || typeof value !== 'string' || !value.trim()
      || (row.when !== undefined && (!row.when || typeof row.when !== 'object' || Array.isArray(row.when)))
      || (row.its_chat !== undefined && typeof row.its_chat?.from_id !== 'string')) {
      throw new Error('tasks.acts_for: each row is { id: "<actor id>" } or { id_ends_with: "<end of actor ids>" }, with an optional when: a task shape, and an optional its_chat: { from_id }.');
    }
    takesUnassigned({}, row.when ? [row.when] : []);
    return row;
  });
}
const actsForId = (row, id) => (row.id !== undefined ? row.id === id : id.endsWith(row.id_ends_with));
/** The first of the task's assignees this computer acts for (actsForRows, each row's `when` fitting the task, and a row with
 *  its_chat only for an actor not in `live`, liveActorChats), or null. Pure. */
export function actedFor(settings, item, live = new Set()) {
  const rows = actsForRows(settings).filter(row => !row.when || takesUnassigned(item, [row.when]));
  return (item?.assignees ?? []).find(id => typeof id === 'string' && rows.some(row => actsForId(row, id) && !(row.its_chat && live.has(id)))) ?? null;
}

/** The file an actor's own chat keeps (its acts_for row's its_chat.from_id read out of its id, and the `chats` row the
 *  `chat` group names, its session_file with `*` and the session's end), or null when the id or the chat row says none. Pure. */
export function chatFileOfActor(settings, row, id) {
  const found = new RegExp(row.its_chat.from_id).exec(id);
  const chat = found?.groups?.session && settings.chats.find(item => item.id === found.groups.chat);
  return chat?.session_file ? home(fill(chat.session_file, { session: `*${found.groups.session}` })) : null;
}

/** The actors among `ids` whose own chat is still live, for acts_for rows that name its_chat: its chat file was written within
 *  chat_idle_minutes (the same fact findChats reads), or which chat is its cannot be told. A chat whose file is gone, or
 *  that has written nothing for chat_idle_minutes, has stalled or ended, and its steps may be taken for it. */
export function liveActorChats(settings, ids, nowMs) {
  const live = new Set();
  const rows = actsForRows(settings).filter(row => row.its_chat);
  for (const id of ids) {
    for (const row of rows.filter(one => typeof id === 'string' && actsForId(one, id))) {
      const pattern = chatFileOfActor(settings, row, id);
      const newest = pattern ? Math.max(-Infinity, ...matchFiles(pattern).map(file => statSync(file).mtimeMs)) : Infinity;
      if (nowMs - newest < settings.chat_idle_minutes * 60_000) live.add(id);
    }
  }
  return live;
}

/** The existing worker may continue the work of only the explicitly configured AI record kinds. An absent or
 * unreadable heartbeat never proves disappearance. Liveness uses the same owner as see-who-can-take-work. */
export function recoveryOwnerKinds(settings) {
  const kinds = settings.tasks?.recover_inactive_owners?.kinds ?? [];
  if (!Array.isArray(kinds) || kinds.some(kind => typeof kind !== 'string' || !kind.trim())) throw new Error('recover_inactive_owners.kinds must name the eligible AI record kinds.');
  return [...new Set(kinds)];
}

export async function ownerLiveness(settings, records, now = new Date()) {
  const kinds = recoveryOwnerKinds(settings);
  const eligible = records.filter(record => record && kinds.includes(record.value?.kind));
  const { who } = await seeWhoCanTakeWork({ input: { records: eligible } }, { now: () => now });
  return new Map(who.map(owner => [owner.id, { ...owner, known: owner.seen_at !== null
    && Array.isArray(owner.value?.can) && owner.value.can.length > 0
    && (owner.value.live?.minutes === undefined || Number.isFinite(owner.value.live.minutes) && owner.value.live.minutes > 0) }]));
}

/** The actual holder, not merely an earlier assignee, must be inactive. The task's own recent persisted progress
 * also keeps it with that holder. Waiting, explicit stops, unknown owners and human-answer steps remain closed.
 * Canonical moveFor supplies the existing stale-take/assignee/continuation conditions; no new lease rule is invented. */
export function recoveryFor(settings, task, owners, workerId, changedAt, now = new Date()) {
  if (!recoveryOwnerKinds(settings).length || !task || taskHasStop(task) || !['open', 'taken'].includes(workerStateOf(task.status, settings))
    || task.stuck || task.in_the_way || task.for && !['anyone', 'ai'].includes(task.for)) return null;
  const assigned = task.assignees ?? [];
  const taken = workerStateOf(task.status, settings) === 'taken';
  const candidates = taken ? [task.taken_by] : assigned;
  for (const id of candidates) {
    const owner = owners.get(id);
    if (!owner?.known || owner.live || id === workerId) continue;
    const grace = owner.value.live?.minutes ?? taskRules.live_minutes_default;
    const progressed = Date.parse(changedAt);
    if (!Number.isFinite(progressed) || now.getTime() - progressed <= grace * 60_000) continue;
    // A previous worker can have held a task acting for an assigned actor. That original delegation is kept;
    // the successor still takes as itself and the canonical take records taken_for without changing assignees.
    const actingFor = assigned.includes(id) ? id
      : taken && typeof task.taken_for === 'string' && assigned.includes(task.taken_for) ? task.taken_for : null;
    if (moveFor(task, 'take', workerId, now, undefined, actingFor).refused) continue;
    return { owner: id, acting_for: actingFor, previous_taken_by: task.taken_by ?? null,
      previous_taken_at: task.taken_at ?? null, owner_seen_at: owner.seen_at, changed_at: changedAt };
  }
  return null;
}

/** A worker's own canonical continuation retains its earlier delegation. The exact old take receipt and the
 * task's retained take_request must agree; a new assignee, stop or unrelated newer take closes this route. */
export function continuationFor(settings, task, record, workerId) {
  if (!task || taskHasStop(task) || workerStateOf(task.status, settings) !== 'open' || task.stuck || task.in_the_way
    || task.continuation?.owner !== workerId || !record || record.agent_id !== workerId) return null;
  // A refused take publishes no new claim or worker. Retain its exact earlier continuation just as a pending take
  // does; the task's kept take_request below still decides whether that original authority exists.
  const old = record.continuing && !record.taken_at && !record.pid ? record.continuing : record;
  const actor = task.released?.by ?? task.resumed?.by;
  const key = `${old.request_key}:take:${task.id}`;
  if (actor !== workerId || !Number.isFinite(Date.parse(old.taken_at)) || task.take_request?.key !== key
    || task.take_request.taken_at !== old.taken_at) return null;
  const assigned = task.assignees ?? [];
  const actingFor = assigned.includes(workerId) || !assigned.length ? null
    : typeof old.acting_for === 'string' && assigned.includes(old.acting_for) ? old.acting_for : undefined;
  if (actingFor === undefined) return null;
  return { request_key: old.request_key, taken_at: old.taken_at, acting_for: actingFor,
    ...(record.worker_finishes ? { worker_finishes: true } : {}) };
}
// A task shape (take_unassigned_when, an acts_for row's when) as the tests a store filters by: a list of values is `in`, true
// and false are `holds`.
const shapeTests = (shape, setting) => Object.fromEntries(Object.entries(shape ?? {}).map(([path, wanted]) => {
  if (!Array.isArray(wanted) && typeof wanted !== 'boolean') throw new Error(`${setting}: ${path} must be a list of values, true or false.`);
  return [path, Array.isArray(wanted) ? { in: wanted } : { holds: wanted }];
}));
/**
 * The tasks this worker may act on, as the alternatives a store filters a task list by (run-a-task-move.mjs recordsInTables
 * `matching`): a task is read when it fits any one. They are every way plan() and runPass can act on a task: it names one of
 * the worker's ids as an assignee, the worker holds it (taken_by) or owns its continuation (a parked or waiting task the
 * worker resumes), it is a turn that names nobody, or it names nobody and fits a shape of tasks.take_unassigned_when
 * (takesUnassigned: a shape's list of values is `in`, true and false are `holds`). `ids` are the ids the worker is known by.
 * With no turns and no shapes, a worker reads only its own tasks. Pure.
 */
export function tasksThisWorkerMayTake(settings, ids) {
  const shapes = settings.tasks?.take_unassigned_when ?? [];
  if (!Array.isArray(shapes)) throw new Error('tasks.take_unassigned_when must be a list of task shapes.');
  const own = [...new Set(ids)];
  const nobody = { assignees: { holds: false } };
  return [
    ...own.map(id => ({ assignees: { contains: [id] } })),
    ...actsForRows(settings).map(row => ({ ...shapeTests(row.when, 'tasks.acts_for when'), assignees: row.id !== undefined ? { contains: [row.id] } : { ends_with: row.id_ends_with } })),
    ...own.map(id => ({ taken_by: { in: [id] } })),
    ...own.map(id => ({ 'continuation.owner': { in: [id] } })),
    ...(settings.turns ? [{ ...nobody, 'source.kind': { in: [settings.turns.source_kind] }, 'source.ref': { holds: true } }] : []),
    ...shapes.map(shape => ({ ...nobody, ...shapeTests(shape, 'tasks.take_unassigned_when') })),
  ];
}
// Why this computer could not finish a step task however its AI answers, or null: the step names checks and its run does
// not judge them (roadOf, below), or its submit names a keyword answer-shape.mjs does not check. The one rule plan() (before
// any claim, so no AI run is spent on it) and finishFromAnswer apply.
/** Whether a task is a workflow step that carries no asks (no instruction, inputs or answer shape to do it by). Pure. */
export const unaskedStep = (item, settings) => Boolean(item?.task) && typeof settings.tasks?.step_task_prefix === 'string'
  && String(item.handoff_id ?? '').startsWith(settings.tasks.step_task_prefix) && !(item.asks && Object.keys(item.asks).length);

/** The memory pressure level the operating system itself acts on, read now (macOS kern.memorystatus_vm_pressure_level:
 * 1 normal, 2 warn, 4 critical), or null where the system reports none. */
export function readMemoryPressure({ read = () => execFileSync('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) } = {}) {
  try { const level = Number.parseInt(String(read()).trim(), 10); return Number.isInteger(level) ? level : null; } catch { return null; }
}

/** The computer's headroom now: the load average of the last minute per core, the free memory in bytes and the memory
 * pressure level (readMemoryPressure). */
export const measureHeadroom = () => ({ load_per_core: loadavg()[0] / availableParallelism(), free_memory_bytes: freemem(), memory_pressure: readMemoryPressure() });

/** Why the memory pressure holds every start back now ('memory pressure warn', named from headroom.memory_pressure_levels),
 * or null when a run may start: the level is one of headroom.start_at_memory_pressure, or none was read, or the computer's
 * settings name no allowed level. Pure. */
export function memoryPressureHolds(level, limits) {
  const allowed = limits?.start_at_memory_pressure;
  if (!Array.isArray(allowed) || !Number.isInteger(level) || allowed.includes(level)) return null;
  return `memory pressure ${limits.memory_pressure_levels?.[String(level)] ?? `level ${level}`}`;
}

/** The mean resident memory (bytes) of the process trees of the runs going now (`pids`, each with every descendant), from
 * one `ps` table. Null when none of them is running, so nothing is guessed. Memory only: a run's CPU is not read from its
 * live tree, as the short-lived programs each of its tool calls starts (hooks, a python3 or node per call) have ended before
 * any ps sees them (footprintAfter reads the load they add instead). */
export function measureRunMemory(pids, { table = () => execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' }) } = {}) {
  const wanted = [...new Set(pids.filter(pid => Number.isInteger(pid) && pid > 0))];
  if (!wanted.length) return null;
  const rows = table().split('\n').map(line => line.trim().split(/\s+/).map(Number)).filter(row => row.length === 3 && row.every(Number.isFinite));
  const children = new Map();
  for (const [pid, ppid] of rows) children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  const rss = new Map(rows.map(([pid, , kb]) => [pid, kb * 1024]));
  const trees = wanted.filter(pid => rss.has(pid)).map(root => {
    let memory = 0;
    for (const seen = new Set(), stack = [root]; stack.length;) {
      const pid = stack.pop();
      if (seen.has(pid)) continue;
      seen.add(pid);
      memory += rss.get(pid) ?? 0;
      stack.push(...(children.get(pid) ?? []));
    }
    return memory;
  });
  return trees.length ? trees.reduce((sum, memory) => sum + memory, 0) / trees.length : null;
}

/** The value at `fraction` of the sorted values (nearest rank), or null for none. Pure. */
const percentileOf = (values, fraction) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))] : null;
};

/** What one run costs, learned from the load itself (settings.footprint), and the state to keep for the next pass. Pure.
 *  kept:     the footprint file's last content ({ starts, samples, memory_bytes }); anything else counts as nothing kept
 *  measured: the headroom measured at this pass ({ load_per_core });  memory: measureRunMemory of the runs going, or null
 *  now:      ms;  rules: settings.footprint ({ settle_seconds, percentile, most_samples })
 * Every pass that starts runs keeps a start mark (startMark: its time, the load before it, how many it started). Once a mark is
 * settle_seconds old, the load has had time to show what those runs add: one sample is the rise of the 1-minute load per core
 * since the mark, divided by every run started from the mark up to now (all of them add to that rise), never below zero. The
 * cost of a run is the `percentile` of the last most_samples samples, so it counts everything a run makes the computer do,
 * the short-lived programs of its tool calls too. → { footprint: { load_per_core, memory_bytes, sample_count, at } or null
 * while no sample was taken, kept: what to write back }. Why (Dec 17 2026): the cost read from live ps trees was 0.0059
 * per core a run; 66 runs started at once at 11:52 AM CST took the Mac from about 30 to a load of 420 by 12:02 PM CST,
 * about 0.21 per core a run. */
export function footprintAfter({ kept, measured, memory, now, rules }) {
  const starts = Array.isArray(kept?.starts) ? kept.starts.filter(mark => Number.isFinite(Date.parse(mark?.at))) : [];
  const samples = Array.isArray(kept?.samples) ? kept.samples.filter(sample => Number.isFinite(sample?.rise_per_run)) : [];
  const settled = mark => now - Date.parse(mark.at) >= rules.settle_seconds * 1000;
  for (const mark of starts.filter(settled)) {
    const runs = starts.filter(other => Date.parse(other.at) >= Date.parse(mark.at)).reduce((sum, other) => sum + other.runs, 0);
    samples.push({ rise_per_run: Math.max(0, measured.load_per_core - mark.load_per_core) / runs, runs, at: new Date(now).toISOString() });
  }
  const recent = samples.slice(-rules.most_samples);
  const memory_bytes = memory ?? (Number.isFinite(kept?.memory_bytes) ? kept.memory_bytes : null);
  const load_per_core = percentileOf(recent.map(sample => sample.rise_per_run), rules.percentile);
  const at = new Date(now).toISOString();
  return {
    footprint: load_per_core === null || memory_bytes === null ? null : { load_per_core, memory_bytes, sample_count: recent.length, at },
    kept: { starts: starts.filter(mark => !settled(mark)), samples: recent, memory_bytes, ...(load_per_core === null ? {} : { load_per_core, sample_count: recent.length }), at },
  };
}

/** The kept footprint state with one more start mark: `runs` runs started now (`now`, ms) at the measured load. Pure. */
export const startMark = (kept, { measured, runs, now }) => ({ ...kept,
  starts: [...(kept.starts ?? []), { at: new Date(now).toISOString(), load_per_core: measured.load_per_core, runs }] });

/** How many runs going now started too recently for the 1-minute load to show them: started (taken_at, else started_at)
 * less than settle_seconds before `now` (ms), and not ended. plan counts each at the footprint on top of the measured load.
 * Pure. */
export const runsTheLoadDoesNotShowYet = (records, settleSeconds, now) => [...records].filter(record => !record.ended_at
  && now - Date.parse(record.taken_at ?? record.started_at) < settleSeconds * 1000).length;

/** Whether one more run fits the measured headroom: the load it adds stays below most_load_per_core and the free memory it
 * leaves stays at or above least_free_memory_bytes and never below zero. Pure. */
export function oneMoreFits(left, footprint, limits) {
  return left.load_per_core + footprint.load_per_core < limits.most_load_per_core
    && left.free_memory_bytes - footprint.memory_bytes >= Math.max(limits.least_free_memory_bytes, 0);
}

/** Why the measured headroom (measureHeadroom) holds every start back now, or null when a run may start: the memory
 * pressure (memoryPressureHolds), else 'the computer has no headroom now' when the load or free memory is past its limit
 * (hasHeadroom). The rule plan() applies to the whole pass before it admits any run. Pure. */
export const startHeldBy = (measured, limits) => memoryPressureHolds(measured.memory_pressure, limits)
  ?? (hasHeadroom(measured, limits) ? null : 'the computer has no headroom now');

/** Whether measured headroom (measureHeadroom) is within settings.headroom: below most_load_per_core, at least least_free_memory_bytes. Pure. */
export function hasHeadroom(measured, limits) {
  if (![limits?.most_load_per_core, limits?.least_free_memory_bytes].every(limit => typeof limit === 'number' && !Number.isNaN(limit))) throw new Error('headroom must name most_load_per_core and least_free_memory_bytes.');
  return measured.load_per_core < limits.most_load_per_core && measured.free_memory_bytes >= limits.least_free_memory_bytes;
}

// The road by which the run that told this step is handed its answer and judges the step's checks (tasks.
// checks_judged_by_their_run.roads, DATA: the row for the task's told_as.source), or null when no run of it judges them. This
// computer hands the answer on by that road and never judges the checks itself. Dec 14 2026: every content run step carries
// checks, and leaving them all here kept 91 content runs paused with no chat open.
const roadOf = (read, settings) => (settings.tasks?.checks_judged_by_their_run?.roads ?? []).find(road => road.source === read?.told_as?.source) ?? null;
const cannotFinishHere = (read, settings) => (taskHasStop(read) ? 'the original task is explicitly stopped'
  : Array.isArray(read?.asks?.checks) && read.asks.checks.length && !roadOf(read, settings) ? 'the task names checks, which this computer does not evaluate'
  : Array.isArray(read?.obligations) && read.obligations.length ? 'the task names obligations that require their original consumer checks'
  : read?.asks?.submit ? uncheckable(read.asks.submit) : null);
// What a step's AI works from, as its workflow gave it, for the task prompt: the step's own input (every asks field but do,
// submit and checks) and, for a step of an engine run, that run's input and its earlier steps' answers (told_as.payload.run,
// the run the answer is told back to), since a step's words name them ("input links", "the read step's output rows.0").
const ASKED = new Set(['do', 'submit', 'checks']);
const givenOf = item => {
  const step = Object.fromEntries(Object.entries(item.asks ?? {}).filter(([key]) => !ASKED.has(key)));
  const run = item.told_as?.payload?.run && typeof item.told_as.payload.run === 'object' ? item.told_as.payload.run : {};
  const given = { ...(Object.keys(step).length ? { step } : {}), ...(run.input !== undefined ? { run_input: run.input } : {}),
    ...(run.answers && Object.keys(run.answers).length ? { earlier_answers: run.answers } : {}) };
  return Object.keys(given).length ? JSON.stringify(given) : 'none';
};
// The step's checks, for the task prompt: the words of each one its run judges the answer by (a check written as words is
// those words; one written as a record is its own JSON), so the AI meets them on its one attempt. 'none' when it names none.
const checksOf = item => {
  const checks = Array.isArray(item.asks?.checks) ? item.asks.checks : [];
  return checks.length ? checks.map(check => (typeof check === 'string' ? check : JSON.stringify(check))).join(' | ') : 'none';
};
// The receipt field keeps its name (job_contract): a receipt written before this change keeps its attempt count.
const taskContract = (task, settings) => Object.fromEntries((settings.tasks?.revision_fields ?? []).map(field => [field, task?.[field] ?? null]));
const home = path => String(path).replace(/^~(?=\/|$)/, homedir());
// The original take belongs to one nonempty actor identity and one valid exact timestamp. A later claim by the same
// actor is not this run's, and missing local fences cannot be filled from a later read. State is checked by each caller.
const sameClaim = (task, job) => typeof job?.agent_id === 'string' && job.agent_id.trim() !== ''
  && typeof job.taken_at === 'string' && Number.isFinite(Date.parse(job.taken_at))
  && task?.taken_by === job.agent_id && task.taken_at === job.taken_at;
// The file a task run writes its answer to ({result, evidence}); this computer checks it and finishes the task (finishFromAnswer).
export const resultFileOf = (settings, handoff_id) => join(home(settings.state_folder), 'results', `${encodeURIComponent(handoff_id)}.json`);

/** A workflow step's existing parent, carried only from the task the shared take actually returned. The hook reads
 * that same task and run again; this receipt is a reference and an exact claim fence, never a substitute open run. */
export function workflowContextOf(task, settings) {
  const rules = settings.tasks?.execution_context;
  const payload = task?.told_as?.payload;
  const run = typeof payload?.run === 'string' ? payload.run : payload?.run?.run;
  const workflow = payload?.workflow ?? task?.workflow;
  const step = payload?.step;
  if (!rules || !settings.tasks_store || !Array.isArray(rules.sources) || !rules.sources.includes(task?.told_as?.source)
    || ![run, workflow, step].every(value => typeof value === 'string' && value.trim())) return null;
  return { protocol: rules.protocol, store: settings.tasks_store, source: task.told_as.source, run, workflow, step };
}

// Programs. A helper the Mac app starts has a short PATH, so a program a command names is looked for on this PATH, then in
// the folders take-open-work.json program_paths names (~ expanded), then by the person's login shell. A program found is
// kept for this process; one not found is looked for again on the next pass, so one installed since runs at once.
const takerData = JSON.parse(readFileSync(new URL('./take-open-work.json', import.meta.url), 'utf8'));
const taskRules = JSON.parse(readFileSync(new URL('../../plan-tasks-and-todo-lists/task-moves.json', import.meta.url), 'utf8'));
// A task's stored status word read as its declared state, then as the state this worker names it by (settings.tasks.worker_states).
const workerStateOf = (status, settings) => settings.tasks.worker_states[stateOfWord(status)];
// The taking order reads priority as a number: the declared words, most urgent highest. The person's own words start at
// from_person (src/inbound-words.json), above every task word, so a task is never taken as the person's own words.
const priorityNumber = word => {
  const index = taskRules.priorities.indexOf(word);
  // Old rows may hold numeric priorities or unrecognized words. They have no declared calendar priority;
  // use the owner's default instead of turning indexOf's -1 into urgency above every declared word.
  return taskRules.priorities.length - (index < 0 ? taskRules.priorities.indexOf(taskRules.default_priority) : index);
};
const PROGRAM_NAME = /^[A-Za-z0-9._+-]+$/;
const resolvedPrograms = new Map();
const isRunnableFile = path => { try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; } };
/** The folders the data names where a program may be installed, ~ expanded, in the order looked in. */
export const programFolders = () => (takerData.program_paths ?? []).map(home);
/** The folders of a PATH (this process's by default), in order. */
export const pathFolders = (env = process.env) => String(env.PATH ?? '').split(':').filter(Boolean);
/** The folders Trillion looks in for a program, in order, without repeats (the words that say a program is missing name them). */
export const foldersTried = (env = process.env) => [...new Set([...pathFolders(env), ...programFolders()])];
/** The program's path as the person's login shell finds it: `$SHELL -lc 'command -v <name>'` within login_shell_lookup_ms of
 * take-open-work.json (zsh when SHELL is unset). Only the last line counts, and only when it is an absolute, runnable file; null otherwise. */
export function loginShellLookup(name, env = process.env) {
  if (typeof name !== 'string' || !PROGRAM_NAME.test(name)) return null;
  try {
    const said = execFileSync(env.SHELL || '/bin/zsh', ['-lc', 'command -v "$1"', 'sh', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: takerData.login_shell_lookup_ms });
    const last = said.trim().split('\n').at(-1)?.trim() ?? '';
    return isAbsolute(last) && isRunnableFile(last) ? last : null;
  } catch { return null; }
}
function findProgram(name, { env = process.env, exists = isRunnableFile, shellLookup = program => (takerData.login_shell_lookup ? loginShellLookup(program, env) : null), folders = programFolders() } = {}) {
  if (typeof name !== 'string' || !name) return null;
  if (isAbsolute(name)) return name;
  if (name.includes('/')) return null;
  for (const folder of [...pathFolders(env), ...folders]) {
    const candidate = join(folder, name);
    if (exists(candidate)) return candidate;
  }
  return shellLookup(name) ?? null;
}
/**
 * The absolute path of the program a command names (argv[0]), or null when it is installed nowhere Trillion looks:
 *   1. an absolute name is itself; 2. a PATH folder holds it; 3. a program_paths folder holds it; 4. the person's login
 *   shell finds it. With options ({ env, exists(path), shellLookup(name), folders }) it is pure; without them a found
 *   path is kept for this process.
 */
export function resolveProgram(name, options) {
  if (options) return findProgram(name, options);
  if (resolvedPrograms.has(name)) return resolvedPrograms.get(name);
  const program = findProgram(name);
  if (program) resolvedPrograms.set(name, program);
  return program;
}
/** Whether a settings row's program (its command's first word) is installed where Trillion looks. */
export const programReady = (row, locate = resolveProgram) => Boolean(locate(row.command[0]));
/** The words a program that is installed nowhere Trillion looks is shown with (words.program_missing_trouble). */
export const programMissingWords = (program, env = process.env) => fill(takerData.words.program_missing_trouble, { program, folders: foldersTried(env).join(', ') });
/** The environment a program Trillion starts gets: this one's, with PATH naming the folders above too, so a program that
 * starts another (a script run by `env node`) finds it as it would in a terminal. */
export const childEnv = (env = process.env) => ({ ...env, PATH: foldersTried(env).join(':') });

const bridgePath = settings => fileURLToPath(new URL(settings.work_mcp.bridge, import.meta.url));

/** Adds the authenticated Trillion MCP bridge to one AI command. The bridge reads the account key from Keychain itself;
 * no key is put in argv, a config file, the child environment or a log. The insertion point and arguments are DATA on
 * the AI row because different command-line hosts place their MCP arguments differently. */
export function withWorkMcp(job, command, settings, folder, options = {}) {
  if (!settings.work_mcp || !job.work_mcp) return command;
  const runtime = options.runtime ?? process.execPath;
  const bridge = options.bridge ?? bridgePath(settings);
  const safe = job.handoff_id.replace(/[^A-Za-z0-9_-]/g, '_');
  const config = join(folder, 'runs', `${safe}.mcp.json`);
  writeFileSync(config, JSON.stringify({ mcpServers: { trillion: { command: runtime, args: [bridge] } } }), { mode: 0o600 });
  const values = { mcp_config: config, runtime_toml: JSON.stringify(runtime), bridge_toml: JSON.stringify(bridge) };
  const added = job.work_mcp.args.map(part => fill(part, values));
  const at = job.work_mcp.insert_at;
  if (!Number.isInteger(at) || at < 1 || at > command.length) throw new Error(`Invalid work_mcp.insert_at for ${job.ai_id}.`);
  return [...command.slice(0, at), ...added, ...command.slice(at)];
}

/** Starts the same stdio bridge (account-mcp-bridge.mjs) the AI will receive and completes an MCP initialize round trip. */
export async function preflightTrillion(settings, { launch = spawn, runtime = process.execPath, bridge = bridgePath(settings) } = {}) {
  const timeoutMs = (settings.work_mcp?.preflight_timeout_seconds ?? 10) * 1000;
  return new Promise((resolve, reject) => {
    let child;
    try { child = launch(runtime, [bridge], { env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (error) { reject(error); return; }
    let settled = false, output = '';
    const finish = error => {
      if (settled) return;
      settled = true; clearTimeout(timer); child.kill?.('SIGTERM');
      if (error) reject(error); else resolve(true);
    };
    const timer = setTimeout(() => finish(new Error('Trillion MCP preflight timed out.')), timeoutMs);
    child.on?.('error', error => finish(error));
    child.on?.('close', code => { if (!settled) finish(new Error(`Trillion MCP preflight ended before initialize (exit ${code}).`)); });
    child.stdout?.on?.('data', chunk => {
      output += chunk.toString();
      const lineEnd = output.indexOf('\n');
      if (lineEnd < 0) return;
      let reply;
      try { reply = JSON.parse(output.slice(0, lineEnd)); } catch { finish(new Error('Trillion MCP preflight returned unreadable output.')); return; }
      if (reply?.id !== 'trillion-preflight' || reply.error || !reply.result) finish(new Error(reply?.error?.message ?? 'Trillion MCP initialize was refused.'));
      else finish();
    });
    child.stdin?.end(`${JSON.stringify({ jsonrpc: '2.0', id: 'trillion-preflight', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'take-open-work-preflight', version: '1' } } })}\n`);
  });
}
// Why a task cannot be taken now, or null when it can: held by another AI, waiting on other work, or something an AI
// said stands in its way. Trillion's own waits (for a chat, for any AI to connect) are exactly what taking it ends.
export function notTakeable(item, nowIso, trillion) {
  if (taskHasStop(item)) return 'the original task is explicitly stopped';
  if (item.state === 'taken' && !(item.hold_until && item.hold_until <= nowIso)) return 'being worked on';
  if (item.state !== 'open' && item.state !== 'taken') return 'being worked on';
  if (item.next_step?.kind === 'dependency') return 'waits for other work';
  if (item.in_the_way && item.in_the_way_by !== trillion) return 'something is in the way';
  return null;
}

// The person's chosen AI row ids in their order (settings.ai_order, else settings.use_ai).
const orderOf = settings => (settings.ai_order?.length ? settings.ai_order : settings.use_ai ? [settings.use_ai] : []);

/**
 * The AI row that runs work now: the first of the person's chosen AIs, in their order (settings.ai_order, else
 * settings.use_ai), that is not resting after reaching its usage limit (settings.resting: { row id: until ISO }).
 * When every chosen AI is resting, the first one (a run then waits for its limit to reset).
 * `runnable(row)` (optional) says whether a row's program is installed where Trillion looks: an AI that is not is passed
 * over for the next of the person's AIs, and when none is, the answer is null (nothing is claimed for an AI that cannot run).
 */
/**
 * Whether an AI rests at `now`, and until when and why: an AI whose `ai_auth` row pools logins rests only while every one
 * of them rests (until the earliest of their resets, with that login's reason); an AI on its own sign-in rests under its
 * own id (settings.resting: { login or AI id: until ISO }). Null when it does not rest.
 */
export function restOf(settings, id, now = new Date().toISOString()) {
  const pooled = restingLogins(settings.ai_auth?.[id], settings.resting, now);
  if (pooled.logins.length) {
    if (!pooled.all) return null;
    const login = pooled.resting.find(name => settings.resting[name] === pooled.earliest);
    return { until: pooled.earliest, because: settings.resting_because?.[login] ?? null, login };
  }
  return settings.resting?.[id] > now ? { until: settings.resting[id], because: settings.resting_because?.[id] ?? null, login: null } : null;
}

/**
 * The rests as they are kept per login: a rest kept under an AI's own id while that AI pools logins (kept before rests were
 * per login, when the AI ran on one login) is read as the rest of the pool's first login, unless that login keeps its own,
 * so it holds that one login and never the others. Pure; `resting` and `because` come back as new objects.
 */
export function restsByLogin(aiAuth, resting = {}, because = {}) {
  const kept = { ...resting };
  const words = { ...because };
  for (const [id, auth] of Object.entries(aiAuth ?? {})) {
    const [first] = loginsOf(auth);
    if (!first || !(id in kept)) continue;
    if (!(first in kept)) { kept[first] = kept[id]; if (id in words) words[first] = words[id]; }
    delete kept[id];
    delete words[id];
  }
  return { resting: kept, resting_because: words };
}

export function chosenAi(settings, now = new Date().toISOString(), runnable = () => true) {
  const order = orderOf(settings);
  if (!order.length) throw new Error(`No AI is chosen on this computer yet. Choose one with node harness/wake-sessions.mjs --choose-ai <${settings.ais.map(item => item.id).join(' | ')}>.`);
  for (const id of order) if (!settings.ais.some(item => item.id === id)) throw new Error(`The chosen AI "${id}" names no row in take-open-work.json ais.`);
  const rowOf = id => settings.ais.find(item => item.id === id);
  const awake = order.find(id => !restOf(settings, id, now) && runnable(rowOf(id))) ?? order.find(id => runnable(rowOf(id)));
  return awake ? rowOf(awake) : null;
}

// The existing local receipt files survive interruption as either the previous whole JSON or the new whole JSON.
// Publish an exclusive claim with a hard link, so two coordinators cannot both replace an absent receipt. No account
// take or worker launch happens until this returns. The same-directory temporary name is never a claim by itself.
function keepStateJson(path, value, { exclusive = false } = {}) {
  const part = `${path}.${process.pid}.${randomUUID()}.part`;
  try {
    writeFileSync(part, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    const file = openSync(part, 'r');
    try { fsyncSync(file); } finally { closeSync(file); }
    if (exclusive) {
      try { linkSync(part, path); }
      catch (error) { if (error.code === 'EEXIST') return false; throw error; }
    } else renameSync(part, path);
    const directory = openSync(dirname(path), 'r');
    try { fsyncSync(directory); } finally { closeSync(directory); }
    return true;
  } finally {
    try { unlinkSync(part); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

/** Keeps that an AI row rests until `until`, and why (<state>/resting.json { id: { until, because } }, read back by
 * readSettings, which also reads the older { id: until }). */
export function restAi(settings, id, until, because = null) {
  const path = join(home(settings.state_folder), 'resting.json');
  const resting = readOwnConfig(path);
  mkdirSync(home(settings.state_folder), { recursive: true });
  keepStateJson(path, { ...resting, [id]: { until, because } });
}

/** Keeps what went wrong with an AI row that did NOT make it rest (a run that could not start, one that timed out
 * with no usage limit in its words), or clears it with `what` null (<state>/trouble.json { id: { at, what } }). */
export function noteTrouble(settings, id, what, at = new Date().toISOString()) {
  const path = join(home(settings.state_folder), 'trouble.json');
  let trouble = {};
  try { trouble = JSON.parse(readFileSync(path, 'utf8')); } catch { /* none yet */ }
  if (what === null && !trouble[id]) return;
  if (what === null) delete trouble[id]; else trouble[id] = { at, what };
  mkdirSync(home(settings.state_folder), { recursive: true });
  writeFileSync(path, JSON.stringify(trouble));
}

// The wall clock in an IANA time zone at an instant: { year, month (1-12), day, hour, minute, second }. Throws for an unknown zone.
const zoneClock = (ms, zone) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    .formatToParts(new Date(ms)).map(part => [part.type, Number(part.value)]));
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute, second: parts.second };
};
// The instant at which a zone's wall clock reads year/month (0-11)/day/hour/minute (Date.UTC carries a day or month past its end).
// The zone's offset is read at the guess and again at the corrected guess, so a time just past a clock change is still right.
const zoneInstant = ({ year, month, day, hour, minute }, zone) => {
  const wall = Date.UTC(year, month, day, hour, minute);
  let guess = wall;
  for (let round = 0; round < 2; round += 1) {
    const clock = zoneClock(guess, zone);
    guess = wall - (Date.UTC(clock.year, clock.month - 1, clock.day, clock.hour, clock.minute, clock.second) - guess);
  }
  return guess;
};

/** When an AI's usage-limit words say it resets (settings.limit_reset): the ISO instant of "resets Oct 13 at 7am
 * (America/Los_Angeles)", or of "resets 7am (America/Los_Angeles)" the next time that clock reads it; null when the words
 * name no (readable) reset, so the caller rests limit_rest_hours instead. */
export function limitResetAt(settings, words, nowMs, localZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const rule = settings.limit_reset;
  const said = providerErrorLines(words).join('\n');
  const found = rule && new RegExp(rule.pattern, 'i').exec(said);
  if (!found) return null;
  const { month, day, hour, minute, meridiem, year, retry, zone: namedZone } = found.groups;
  // Codex renders its retry clock in the native host's local timezone, including an explicit year when not today.
  // The existing zoned 'resets' format still needs its zone; neither a past local retry nor an explicit year rolls.
  if ((!namedZone && !year && !retry) || Number(hour) < 1 || Number(hour) > 12 || Number(minute ?? 0) > 59) return null;
  const zone = namedZone ?? localZone;
  const at = { hour: (Number(hour) % 12) + (meridiem.toLowerCase() === 'pm' ? 12 : 0), minute: Number(minute ?? 0) };
  try {
    const today = zoneClock(nowMs, zone);
    const named = month ? rule.months.indexOf(month.toLowerCase()) : today.month - 1;
    if (named < 0) return null;
    const first = { ...at, year: year ? Number(year) : today.year, month: named, day: month ? Number(day) : today.day };
    let instant = zoneInstant(first, zone);
    const actual = zoneClock(instant, zone);
    if (actual.year !== first.year || actual.month !== first.month + 1 || actual.day !== first.day
      || actual.hour !== first.hour || actual.minute !== first.minute) return null;
    if ((year || retry) && instant <= nowMs) return null;
    // Already past: a dated reset is next year's, a bare time is tomorrow's.
    if (instant <= nowMs) instant = zoneInstant(month ? { ...first, year: first.year + 1 } : { ...first, day: first.day + 1 }, zone);
    return new Date(instant).toISOString();
  } catch { return null; /* an unknown time zone */ }
}

/** Until when an AI rests after its words said it reached its limit: the reset they name, else limit_rest_hours from now. */
export const restUntil = (settings, words, nowMs) => limitResetAt(settings, words, nowMs) ?? new Date(nowMs + settings.limit_rest_hours * 3_600_000).toISOString();

/** The data's `computer_args` applied: for each rule whose setting `values` (this computer's settings.json) has, its args
 * go right after that program's name in every AI, chat and triage model command. Pure; settings come back as given when no rule applies. */
export function withComputerArgs(settings, values) {
  const rules = (settings.computer_args ?? []).filter(rule => typeof values?.[rule.setting] === 'string' && values[rule.setting]);
  if (!rules.length) return settings;
  const given = Object.fromEntries(rules.map(rule => [rule.setting, home(values[rule.setting])]));
  const add = command => rules.reduce((argv, rule) => (argv[0] === rule.program ? [argv[0], ...rule.args.map(part => fill(part, given)), ...argv.slice(1)] : argv), command);
  return {
    ...settings,
    ais: settings.ais.map(row => ({ ...row, command: add(row.command) })),
    chats: settings.chats.map(row => ({ ...row, command: add(row.command), ...(row.retry_command ? { retry_command: add(row.retry_command) } : {}),
      ...(row.turn ? { turn: { ...row.turn, ...Object.fromEntries(['start', 'resume'].filter(key => Array.isArray(row.turn[key])).map(key => [key, add(row.turn[key])])) } } : {}) })),
    ...(settings.triage ? { triage: { ...settings.triage, models: settings.triage.models.map(row => ({ ...row, command: add(row.command) })) } } : {}),
  };
}

/** Provider errors from native plain output or JSONL error envelopes. Structured assistant/tool text is not a provider
 * refusal, even if it quotes a usage-limit message. Codex's actual error uses a typographic apostrophe. */
export function providerErrorLines(words) {
  return String(words ?? '').split('\n').flatMap(line => {
    let row;
    try { row = JSON.parse(line); } catch { return [line]; }
    const error = row?.type === 'error' ? row : row?.type === 'turn.failed' ? row.error
      : row?.type === 'item.completed' && row.item?.type === 'error' ? row.item : null;
    if (error) return [error.message, error.code, error.codex_error_info].filter(value => typeof value === 'string');
    if (row?.type === 'result' && row.is_error === true) return [row.result, ...(Array.isArray(row.errors) ? row.errors : [])].filter(value => typeof value === 'string');
    return [];
  }).map(line => line.replaceAll('\u2019', "'"));
}

/** Whether a failed AI run contains a provider usage-limit refusal; the caller checks the process outcome first. */
export const reachedLimit = (settings, words) => providerErrorLines(words).some(line =>
  (settings.limit_patterns ?? []).some(pattern => new RegExp(pattern, 'im').test(line)));

/** The line of a run's words in which the provider refused the login itself (settings.login_refused.patterns: an account
 * or organisation refusal, never a task's own failure), or null. Such a login is rested and no next task is run on it, so a
 * refused login never burns task after task (Dec 1 2026, 7:55-8:00 PM CST: "Your organization has disabled Claude
 * subscription access for Claude Code" ended a run every 40-60 s and gave each task back). Pure. */
export function loginRefusedLine(settings, words) {
  const patterns = (settings.login_refused?.patterns ?? []).map(pattern => new RegExp(pattern, 'i'));
  return String(words ?? '').split('\n').find(line => patterns.some(pattern => pattern.test(line)))?.trim().slice(0, 300) ?? null;
}
/** The board finding for one refused login (settings.login_refused.finding, its holes filled), one row per computer and
 * login: the same row is counted again by each refusal, and marked Done when a run on that login finishes a task. Pure. */
export function loginRefusedFinding(settings, { computer, login, ai, said, at }) {
  const rules = settings.login_refused.finding;
  const slug = text => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const values = { computer, login, ai, said, computer_slug: slug(computer), login_slug: slug(login) };
  return { id: fill(rules.id, values), title: fill(rules.title, values).slice(0, 300), description: fill(rules.description, values),
    labels: rules.labels, details: { computer, login, ai, said, at, found_by: rules.found_by } };
}
/** An AI row's own environment (`env`, names to text), checked. Pure. */
export function envOf(ai) {
  const env = ai.env ?? {};
  if (!env || typeof env !== 'object' || Array.isArray(env) || !Object.values(env).every(value => typeof value === 'string')) {
    throw new Error(`The AI row ${ai.id} names an env that is not names to text.`);
  }
  return env;
}

/** The chat row whose source_prefix starts this source id, with the session id after it. */
export function chatOf(settings, source_id) {
  const row = settings.chats.find(item => typeof source_id === 'string' && source_id.startsWith(item.source_prefix));
  return row ? { row, session: source_id.slice(row.source_prefix.length) } : null;
}

/** The chat a task is addressed to: its source ref when the source's kind is settings.turns.source_kind, else null.
 *  This chooses the executor, not the task's completion contract. Only an explicit answer schema permits finishTurn. */
export const turnOf = (settings, item) => (item?.task && settings.turns && item.source?.kind === settings.turns.source_kind
  && typeof item.source.ref === 'string' && item.source.ref ? item.source.ref : null);

/** One value read out of a run's standard output by a chat row's rule (`turn.session`, `turn.reply`):
 *  { from: "stdout" } is all of it, trimmed; { from: "stdout_lines", where, path, last } is `path` of the first (or last)
 *  JSON line whose fields equal every field of `where` (nested objects compare field by field). → the text, or null. */
export function readOut(rule, text) {
  if (rule?.from === 'stdout') { const whole = String(text ?? '').trim(); return whole || null; }
  if (rule?.from !== 'stdout_lines') return null;
  const matches = (value, want) => (want && typeof want === 'object' && !Array.isArray(want)
    ? value && typeof value === 'object' && Object.entries(want).every(([key, inner]) => matches(value[key], inner))
    : value === want);
  let found = null;
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!matches(row, rule.where ?? {})) continue;
    const value = (rule.path ?? []).reduce((at, key) => (at && typeof at === 'object' ? at[key] : undefined), row);
    if (typeof value !== 'string' || !value.trim()) continue;
    found = value;
    if (!rule.last) break;
  }
  return found;
}

/** Finishes a turn from what its run said: the reply (the chat row's turn.reply rule over the run's standard output) as the
 *  person sees it, with where the conversation continues (`in`, a source ref the next turn names), who takes it (`to`) and
 *  the computer. A run that said nothing back is refused with the words of settings.words.turn_empty. → refusal words or null. */
export async function finishTurn(call, settings, { job, read, out, outPath, logPath, computer, at = new Date() }) {
  const chat = chatOf(settings, job.source_id);
  const reply = readOut(chat?.row.turn?.reply, out);
  if (!reply) return fill(settings.words.turn_empty, { log: logPath });
  const session = job.fresh ? (job.session || readOut(chat.row.turn.session, out)) : chat.session;
  const result = { reply, ...(session ? { in: `${chat.row.source_prefix}${session}` } : {}), to: String(job.agent_id).includes(':') ? job.agent_id : `${settings.tasks.ai_kind}:${job.agent_id}`, on: computer, ai: chat.row.id };
  // A reply can be the answer only when the task explicitly declares its shape. The shared answer finisher checks
  // that contract; an ordinary task's real outcome is never inferred from stdout or an old answer-present acceptance.
  if ((read?.obligations ?? []).length) return fill(settings.words.answer_refused, { why: 'a turn has no parts to check on their own' });
  return finishWithAnswer(call, settings, { job, read, answer: result, at,
    evidence: { ref: `${computer}:${outPath}`, observation: fill(settings.words.turn_evidence, { ai: chat.row.id, chars: reply.length }) } });
}

/**
 * What to start now. Pure.
 *   open:     the account's work (read-work-tree rows: handoff_id, state, status, to_agent, input, handed_at, hold_until)
 *   agents:   published agent cards ({ agent_id, takes_work, source_id })
 *   settings: take-open-work.json
 *   started:  Map handoff_id → local record ({ mode, source_id, ended_at })
 *   headroom: the computer's headroom measured now (measureHeadroom)
 *   footprint: what one run costs, learned from the load (footprintAfter: { memory_bytes, load_per_core }), or null while
 *             no run's cost has been measured on this computer
 *   unseen:   runs going that started too recently for the load to show them (runsTheLoadDoesNotShowYet)
 *   chats:    Map source_id → { cwd, idle, bytes } for chat sessions found on this computer
 *   agent_id: this computer's agent id;  computer: its name;  now: ISO time
 *   runnable(row): whether a settings row's program is installed where Trillion looks (default: every row is)
 * → { ready: every job that could start, in taking order; start: those of them, in that order, that the measured headroom
 *     holds, each counted at the measured footprint (oneMoreFits), and that max_concurrent allows
 *     ([{ handoff_id, mode, agent_id, command, cwd, prompt, source_id? }]); left: { reason: count } }
 */
// The workflow a task is a step of: the one its told_as names, else the task's own workflow field. Null for other work.
const workflowOf = item => item?.told_as?.payload?.workflow ?? item?.workflow ?? null;
/** Whether the giver of this task waits on it now: its giver_waits_until (kept by the tasks owner from a give with --wait)
 * is still ahead of `now` (ISO). Such a task is taken on its own lane (plan). Pure. */
export const giverWaits = (item, now) => typeof item?.giver_waits_until === 'string' && Date.parse(item.giver_waits_until) > Date.parse(now);
/** The taking order with the settings' workflow order (tasks.workflow_order.first, DATA, first listed first): a task whose
 * giver waits on it now comes first (giverWaits), then the person's own words, then the steps of the listed workflows in
 * their listed order, then everything else; within each, takingOrder (priority, then age). Dec 14 2026: content steps
 * waited behind older work of every other kind. Dec 17 2026: a spoken turn waited behind 428 correction steps. */
export function takingOrderOf(settings, now = new Date().toISOString()) {
  const first = settings.tasks?.workflow_order?.first ?? [];
  const place = item => { const at = first.indexOf(workflowOf(item)); return at < 0 ? first.length : at; };
  return (a, b) => (Number(giverWaits(b, now)) - Number(giverWaits(a, now))) || (Number(isOwnWork(b)) - Number(isOwnWork(a)))
    || (place(a) - place(b)) || takingOrder(a, b);
}
/** Whether a task is a step of a workflow whose steps only the chat that started it takes (tasks.workflow_order.
 * only_its_own_chat, DATA): such a step is taken here only when it names this worker itself, never acting for another
 * chat. Dec 14 2026: 2,244 open steps were chats' own workflow:do-a-job-no-workflow-fits-yet jobs. Pure. */
export const onlyItsOwnChat = (item, settings) => (settings.tasks?.workflow_order?.only_its_own_chat ?? []).includes(workflowOf(item));

export function plan({ open, agents, settings, started, headroom, footprint = null, unseen = 0, chats, agent_id, computer, now, triaged = null, runnable = () => true, liveChats = new Set() }) {
  // What the person said themselves (a share from their phone, their own message: priority at or above
  // src/inbound-words.json from_person) goes first (takingOrder).
  const own = isOwnWork;
  const held = startHeldBy(headroom, settings.headroom);
  const cap = settings.max_concurrent ?? Infinity;
  if (cap !== Infinity && (!Number.isInteger(cap) || cap < 0)) throw new Error('max_concurrent must be a nonnegative integer.');
  // Started receipts outlive the helper. Recovery has already marked dead workers ended, so a still-open receipt
  // reserves its slot even after this coordinator restarts.
  // A run started for a waiting giver (giver_waits) is on its own lane and holds no max_concurrent slot.
  const running = [...started.values()].filter(record => !record.ended_at && !record.giver_waits).length;
  const sourceOwners = new Map(agents.filter(card => card.takes_work && card.source_id).map(card => [card.source_id, card.agent_id]));
  const busyChats = new Set([...started.values()].filter(record => (record.mode === 'chat' || record.mode === 'turn') && record.source_id && !record.ended_at).map(record => record.source_id));
  // The AI that takes unnamed work now: the first chosen AI whose program is installed (null when none is).
  const ai = chosenAi(settings, now, runnable);
  const left = {};
  const leave = reason => { left[reason] = (left[reason] ?? 0) + 1; };
  const ready = [];
  const ordered = [...open].sort(takingOrderOf(settings, now));
  for (const item of ordered) {
    if (item.state === 'finished') continue;
    const why = notTakeable(item, now, settings.trillion_marks_as);
    if (why) { leave(why); continue; }
    // `started` holds every job this computer started that runPass did not admit for another attempt (a job stopped at a usage
    // limit is admitted through the same attempts as any other), so each one is left here. Dec 1 2026, 7:18 PM CST: a task
    // whose three attempts had all ended at limits (limit_hit) was planned into the only slot every pass and refused at its
    // claim as already started, so 32 tasks waited behind it.
    if (started.has(item.handoff_id)) { leave('already started here'); continue; }
    if (item.task && onlyItsOwnChat(item, settings) && !item.assignees.includes(agent_id)) { leave('only its own chat takes this workflow\'s steps'); continue; }
    const source_id = item.input?.arrived?.source_id;
    const recovery = item.task && !liveChats.has(item.recovery?.owner) ? item.recovery : null;
    const continuing = item.task ? item.continuing : null;
    const step = item.task && (String(item.handoff_id).startsWith(settings.tasks?.step_task_prefix ?? '\0')
      || settings.tasks?.execution_context?.sources?.includes(item.told_as?.source));
    const ownAnswerAcceptance = { outcome: requestedOutcome(item), target: { type: settings.tasks?.kind, id: item.handoff_id }, rules: [{ id: 'outcome', path: 'answer', required: true }] };
    // A chat source is an address. Without an explicit answer schema this is the original work, even on its first
    // attempt, before it has saved obligations or acceptance. A presence-only acceptance from an older worker does
    // not authorize that worker's reply fallback either.
    const original = item.task && !step && (!item.asks?.submit || Boolean(item.obligations?.length)
      || Boolean(item.acceptance && !sameAcceptance(item.acceptance, ownAnswerAcceptance)));
    const addressedTurn = turnOf(settings, item);
    let turn = addressedTurn;
    if (!turn && original && (settings.tasks_store || recovery || continuing)) {
      const native = row => settings.chats.find(chat => (chat.ai ?? chat.id) === row.id
        && chat.turn?.task_context === true && Array.isArray(chat.turn.start));
      const capable = chosenAi(settings, now, row => runnable(row) && Boolean(native(row)));
      const chat = capable && native(capable);
      if (!chat) { leave('no configured native turn can continue this original task'); continue; }
      turn = `${chat.source_prefix}${settings.turns.new_session}`;
    }
    // A task names its assignees (record ids of anyone; none means anyone may take it). A chat's work names one AI in to_agent.
    // A task that names nobody is this worker's only when it fits a shape this computer declares (tasks.take_unassigned_when,
    // DATA; takesUnassigned); otherwise it is left, so only the tasks that name this worker's own id are taken. A turn that
    // names nobody is taken where its chat is (the session's own computer is its address), or, for a new chat, by whichever
    // computer takes it first.
    if (item.task && item.assignees.length === 0 && !addressedTurn && !recovery && !continuing && !takesUnassigned(item, settings.tasks?.take_unassigned_when ?? [])) { leave('handed to nobody'); continue; }
    const named = item.task ? item.assignees.length > 0 && !item.assignees.includes(agent_id) && !recovery && !continuing && !actedFor(settings, item, liveChats)
      : Boolean(item.to_agent) && sourceOwners.get(source_id) !== item.to_agent;
    if (named) { leave(item.task && actedFor(settings, item) ? 'its chat is still live' : 'handed to a named agent'); continue; }
    // With a triage step (settings.triage, harness/triage-open-work.mjs), only work it sorted as real work is run.
    if (triaged && !own(item) && !item.input?.arrived?.from_person && !(item.to_agent && sourceOwners.get(source_id) === item.to_agent)
      && !String(item.from_agent ?? '').startsWith(settings.triage.agent_id_prefix)) {
      const verdict = triaged.get(item.handoff_id);
      const then = verdict && settings.triage.outcomes.find(row => row.id === verdict.outcome)?.then;
      if (then !== 'take') { leave(verdict ? 'triaged as not needing a run' : 'waits for triage'); continue; }
    }
    let job;
    if (turn) {
      // A turn: the person's words, as they are, to the chat its source names (turns, and the chat row's `turn` block).
      const chat = chatOf(settings, turn);
      if (original && (!settings.tasks_store || !settings.tasks?.execution_context || chat?.row.turn?.task_context !== true)) {
        leave('the native turn has no declared original-task admission'); continue;
      }
      const fresh = Boolean(chat) && chat.session === settings.turns.new_session;
      // A chat whose row names no session file is found where its turn is handed: on this computer when the turn names it.
      const handedHere = item.assignees.includes(agent_id);
      const found = !chat || fresh ? null : chat.row.session_file ? chats.get(turn)
        : handedHere ? { cwd: home(settings.working_folder), quiet: true, bytes: 0 } : null;
      const command = chat?.row.turn?.[fresh ? 'start' : 'resume'];
      const why = !chat || !Array.isArray(command) ? 'no chat row says how to talk to it'
        : !fresh && !found ? 'waits for its own chat'
        : found && found.bytes > settings.chat_largest_bytes ? 'its chat is too long to resume'
        : !fresh && (busyChats.has(turn) || !found.quiet) ? 'its chat is busy'
        : !runnable({ ...chat.row, command }) ? 'its AI is not installed here' : null;
      if (why) { leave(why); continue; }
      const words = [item.description, requestedOutcome(item)].find(said => typeof said === 'string' && said.trim());
      if (!words) { leave('the turn says nothing'); continue; }
      const session = fresh ? (chat.row.turn.session?.mint === 'uuid' ? randomUUID() : '') : chat.session;
      const prompt = original ? fill(settings.prompts.original_task, { handoff_id: item.handoff_id, agent_id,
        outcome: requestedOutcome(item), words, continuation: item.continuation ? JSON.stringify(item.continuation) : 'none',
        finish_tool: settings.tasks.finish_tool, move_tool: settings.tasks.move_tool }) : fill(settings.turns.prompt, { words });
      job = { handoff_id: item.handoff_id, mode: 'turn', agent_id, source_id: turn, fresh, session, cwd: found?.cwd ?? home(settings.working_folder), prompt,
        // The AI the run is, for its login (ai_auth), rest and trouble: the `ais` row the chat row names (`ai`), else the
        // chat row's own id. Keyed by the chat row id, the always-on's Claude Code turn found no login ("Not logged in",
        // 4:58 AM CST Nov 22 2026): its logins are kept under the AI `claude`, its chat row is `claude-code`.
        command: command.map(part => fill(part, { session, prompt })), ai_id: chat.row.ai ?? chat.row.id, work_mcp: chat.row.work_mcp,
        ...(original ? { worker_finishes: true } : {}),
        ...(typeof chat.row.turn.stdin === 'string' ? { stdin: fill(chat.row.turn.stdin, { session, prompt }) } : {}) };
    } else if (typeof source_id === 'string' && source_id) {
      const chat = chatOf(settings, source_id);
      const found = chats.get(source_id);
      // Its chat's first turn is over and no chat took it (the account's anyone_from): any AI of the person's may.
      const anyone = typeof item.anyone_from === 'string' && item.anyone_from <= now;
      const resumable = chat && found && found.bytes <= settings.chat_largest_bytes;
      const why = !chat || !found ? 'waits for its own chat' : found.bytes > settings.chat_largest_bytes ? 'its chat is too long to resume'
        : !found.idle || busyChats.has(source_id) ? 'its chat is busy' : !runnable(chat.row) ? 'its AI is not installed here' : null;
      if (why && (item.to_agent || !(anyone && (!resumable || why === 'its chat is busy')))) { leave(why); continue; }
      if (!why) {
        const chat_agent_id = item.to_agent ?? fill(settings.chat_agent_id, { session: chat.session });
        const prompt = fill(settings.prompts.chat, { handoff_id: item.handoff_id, source_id, chat_agent_id, computer });
        job = { handoff_id: item.handoff_id, mode: 'chat', agent_id: chat_agent_id, source_id, cwd: found.cwd, prompt,
          command: chat.row.command.map(part => fill(part, { session: chat.session, prompt })), ai_id: chat.row.ai ?? chat.row.id, work_mcp: chat.row.work_mcp };
      }
    }
    if (!job) {
      if (unaskedStep(item, settings)) { leave('a workflow step with no asks'); continue; }
      const unchecked = item.task ? cannotFinishHere(item, settings) : null;
      if (unchecked) { leave(unchecked); continue; }
      if (!ai) { leave('no chosen AI is installed here'); continue; }
      const prompt = fill(item.task ? settings.prompts.task : settings.prompts.claim, { handoff_id: item.handoff_id, agent_id, computer, take_tool: settings.tasks?.take_tool, move_tool: settings.tasks?.move_tool, finish_tool: settings.tasks?.finish_tool, continuation: item.continuation ? JSON.stringify(item.continuation) : 'none', do: item.asks?.do ?? requestedOutcome(item) ?? '', given: givenOf(item), submit: JSON.stringify(item.asks?.submit ?? null), checks: checksOf(item), result_file: resultFileOf(settings, item.handoff_id) });
      job = { handoff_id: item.handoff_id, mode: 'claim', agent_id, cwd: home(settings.working_folder), prompt,
        command: ai.command.map(part => fill(part, { prompt })), ai_id: ai.id, work_mcp: ai.work_mcp, ...(ai.env ? { env: envOf(ai) } : {}) };
    }
    // Named turns must honor the same provider rest as unnamed work. Otherwise a source chat can repeatedly start
    // its exhausted login even though the worker already recorded the provider's reset.
    if (restOf(settings, job.ai_id, now)) { leave('its AI is resting'); continue; }
    if (item.task) {
      job.job_contract = taskContract(item, settings);
      // The actor this computer takes it for: one of its assignees it acts for, when the task does not name this worker.
      if (item.assignees.length > 0 && !item.assignees.includes(agent_id)) job.acting_for = actedFor(settings, item, liveChats);
      if (recovery) { job.recovery = recovery; job.acting_for = recovery.acting_for; }
      if (continuing) { job.continuing = continuing; job.acting_for = continuing.acting_for; delete job.recovery; }
    }
    if (item.task && giverWaits(item, now)) job.giver_waits = true;
    ready.push(job);
    if (job.mode === 'chat') busyChats.add(source_id);
    if (job.mode === 'turn' && !job.fresh) busyChats.add(job.source_id);
  }
  // What starts: the ready jobs in taking order, each while the measured headroom holds one more run at the measured
  // footprint (oneMoreFits: load below its limit, free memory never below least_free_memory_bytes nor below zero), every
  // run started here counted against what is left. No number caps it. A computer that never measured a run starts one, so
  // the next pass measures it. A task a giver waits on now (giverWaits, first in the taking order) needs no max_concurrent
  // place; other work stops at max_concurrent. workflow_order and everything else keep their order. Why (Dec 17 2026, the
  // coordinator): a spoken turn waited To do behind 428 say-each-rule steps while one run started per pass at a load of
  // 0.3 to 0.6 per core of 4.5; 428 runs at about 400 MB each would need 190 GB of a 128 GB Mac, so each start counts.
  // The runs started too recently for the 1-minute load to show them (unseen, runsTheLoadDoesNotShowYet) are counted at the
  // footprint on top of the measured load, so passes a minute apart never each admit the same room again. Why (Dec 17 2026):
  // 66 runs started at 11:52 AM CST while the load still read 1.42 per core; it reached 23 per core ten minutes later.
  const start = [];
  const remaining = { ...headroom, load_per_core: headroom.load_per_core + (footprint ? footprint.load_per_core * unseen : 0) };
  let batchRunning = running;
  for (const job of ready) {
    const why = held ?? (!job.giver_waits && batchRunning >= cap ? 'this computer is already running its allowed tasks'
      : footprint ? (oneMoreFits(remaining, footprint, settings.headroom) ? null : 'the computer has no headroom for one more run now')
      : start.length ? 'no run is measured on this computer yet, so one starts and the next pass measures it' : null);
    if (why) { leave(why); continue; }
    start.push(job);
    if (!job.giver_waits) batchRunning += 1;
    if (footprint) { remaining.free_memory_bytes -= footprint.memory_bytes; remaining.load_per_core += footprint.load_per_core; }
  }
  return { start, ready, left };
}

/** What the triage step sorted here: Map handoff_id → { outcome, then, reason } (harness/triage-open-work.mjs writes it). */
export function readTriaged(folder) {
  const dir = join(folder, 'triaged');
  const found = new Map();
  let names = [];
  try { names = readdirSync(dir); } catch { return found; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try { const record = JSON.parse(readFileSync(join(dir, name), 'utf8')); found.set(record.handoff_id, record); } catch { /* being written */ }
  }
  return found;
}

/** Local records of what was started here: one file per handoff, created exclusively. */
export function startedRecords(folder) {
  const dir = join(folder, 'started');
  mkdirSync(dir, { recursive: true });
  const rearming = new Set();
  const path = id => {
    const encoded = join(dir, `${encodeURIComponent(id)}.json`);
    const legacy = join(dir, `${id.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
    try { if (JSON.parse(readFileSync(legacy, 'utf8')).handoff_id === id) return legacy; } catch { /* no matching older receipt */ }
    return encoded;
  };
  const read = name => {
    try {
      const record = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (!record || typeof record.handoff_id !== 'string' || !record.handoff_id) throw new Error('missing task identity');
      return record;
    } catch (error) {
      throw new Error(`The local task receipt ${name} is unreadable; preserve it and reconcile its original claim before taking more work.`, { cause: error });
    }
  };
  return {
    file: path,
    one(id) {
      const file = path(id);
      try { accessSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      const record = read(file.slice(dir.length + 1));
      if (record.handoff_id !== id) throw new Error('The local task receipt names another task.');
      return record;
    },
    all() {
      const found = new Map();
      const names = readdirSync(dir);
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const record = read(name); found.set(record.handoff_id, record);
      }
      // rearm archives an ended receipt before the next exclusive claim. If the coordinator dies between them,
      // recover that exact ended receipt, including its attempt budget, rather than treating the task as unseen.
      const archived = new Map();
      for (const name of names.filter(name => name.endsWith('.history'))) {
        const record = read(name);
        if (record.rearm_pending !== true || found.has(record.handoff_id) || rearming.has(record.handoff_id)) continue;
        const previous = archived.get(record.handoff_id);
        if (!previous || (record.attempt ?? 1) > (previous.attempt ?? 1)) archived.set(record.handoff_id, record);
      }
      for (const [id, record] of archived) {
        if (!record.ended_at) throw new Error(`The archived task receipt ${id} has no end; preserve its ownership before taking more work.`);
        if (keepStateJson(path(id), record, { exclusive: true })) found.set(id, record);
        else found.set(id, read(path(id).slice(dir.length + 1)));
      }
      return found;
    },
    history() {
      return readdirSync(dir).filter(name => name.endsWith('.history')).map(read);
    },
    // Exclusive create: false when this computer already started (or is starting) that handoff.
    claim(record) {
      const kept = keepStateJson(path(record.handoff_id), record, { exclusive: true });
      rearming.delete(record.handoff_id);
      return kept;
    },
    update(id, change) {
      const record = { ...JSON.parse(readFileSync(path(id), 'utf8')), ...change };
      keepStateJson(path(id), record);
      return record;
    },
    rearm(id) {
      const earlier = JSON.parse(readFileSync(path(id), 'utf8'));
      if (!earlier.ended_at) return null;
      const attempt = earlier.attempt ?? 1;
      // Only archives made by this interrupted-rearm protocol are candidates for restoration. Old histories may
      // intentionally outlive retired receipts and must never be recreated merely because their current file is gone.
      keepStateJson(path(id), { ...earlier, rearm_pending: true });
      renameSync(path(id), `${path(id)}.attempt-${attempt}.history`);
      rearming.add(id);
      return attempt + 1;
    },
  };
}

// How long a task may sit between its local record and its process before it counts as lost.
const STARTING_MS = 5 * 60_000;
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
// A chat's kept file can be larger than one string may be (a long Codex or Claude session passes 512 MB, and reading it
// whole threw "Cannot create a string longer than 0x1fffffe8 characters", so no waiting work ever started). Lines are
// read a block at a time until `take` says it has what it needs.
const BLOCK_BYTES = 1 << 20;
export function eachLine(file, take) {
  const fd = openSync(file, 'r');
  try {
    const block = Buffer.alloc(BLOCK_BYTES);
    let rest = '';
    for (let at = 0; ;) {
      const read = readSync(fd, block, 0, BLOCK_BYTES, at);
      at += read;
      const lines = (rest + block.toString('utf8', 0, read)).split('\n');
      rest = read ? lines.pop() : '';
      for (const line of lines) if (take(line)) return;
      if (!read) return;
    }
  } finally { closeSync(fd); }
}

// The last `bytes` of a file as text, without reading the rest.
export function tailOf(file, bytes) {
  const size = statSync(file).size;
  const fd = openSync(file, 'r');
  try {
    const block = Buffer.alloc(Math.min(bytes, size));
    const read = readSync(fd, block, 0, block.length, size - block.length);
    return block.toString('utf8', 0, read);
  } finally { closeSync(fd); }
}

// Marks name once in folder (an exclusive create): true the first time, false after.
function markOnce(folder, name) {
  mkdirSync(folder, { recursive: true });
  try { closeSync(openSync(join(folder, `${makeHashCodeHexFromBytes(Buffer.from(name)).replace(/^1f:/, '')}.mark`), 'wx')); return true; } catch { return false; }
}

/** Where each chat named by the open work lives on this computer, and whether it has been idle long enough. */
export function findChats(settings, sourceIds, nowMs) {
  const found = new Map();
  for (const source_id of sourceIds) {
    const chat = chatOf(settings, source_id);
    // A chat row that names no session_file keeps its chats where no file shows them (a database of its own): such a chat
    // is found where its turn is handed (plan), never by looking here.
    if (!chat?.row.session_file) continue;
    const pattern = home(fill(chat.row.session_file, { session: chat.session }));
    const file = matchFiles(pattern)[0];
    if (!file) continue;
    // A row that names no working_folder_at runs its chats in this computer's working folder.
    let cwd = Array.isArray(chat.row.working_folder_at) ? null : home(settings.working_folder);
    if (!cwd) eachLine(file, line => {
      if (!line.trim()) return false;
      let row;
      try { row = JSON.parse(line); } catch { return false; }
      const value = chat.row.working_folder_at.reduce((at, key) => (at && typeof at === 'object' ? at[key] : undefined), row);
      if (typeof value === 'string' && value) { cwd = value; return true; }
      return false;
    });
    if (!cwd) continue;
    const kept = statSync(file);
    // quiet: nothing has written the chat for turns.quiet_seconds, so a turn may resume it (a turn waits only for the chat's
    // own run to end and this short quiet, never the chat_idle_minutes a chat's handed work waits).
    found.set(source_id, { cwd, idle: nowMs - kept.mtimeMs >= settings.chat_idle_minutes * 60_000, quiet: nowMs - kept.mtimeMs >= (settings.turns?.quiet_seconds ?? 0) * 1000, bytes: kept.size });
  }
  return found;
}

// A path pattern where each "*" matches within one folder name.
export function matchFiles(pattern) {
  const parts = pattern.split('/').filter(Boolean);
  let paths = ['/'];
  for (const part of parts) {
    const next = [];
    const test = part.includes('*') ? new RegExp(`^${part.split('*').map(text => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`) : null;
    for (const at of paths) {
      if (!test) { next.push(join(at, part)); continue; }
      let names = [];
      try { names = readdirSync(at); } catch { continue; }
      for (const name of names) if (test.test(name)) next.push(join(at, name));
    }
    paths = next;
  }
  return paths.filter(path => { try { return statSync(path).isFile(); } catch { return false; } });
}

// Whether two acceptances name the same outcome, target and rules, whatever the order their keys were stored in.
const canonical = value => (Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value);
const sameAcceptance = (saved, wanted) => Boolean(saved) && JSON.stringify(canonical(saved)) === JSON.stringify(canonical(wanted));

/**
 * Finishes a task run from its result file: the answer is checked against the step's submit shape (asks.submit) and refused
 * when it names a keyword this computer does not check or when the task names checks its run does not judge (asks.checks;
 * a step told back by a road of tasks.checks_judged_by_their_run.roads is handed to its run, which judges the checks: through
 * the road's answer_with command, which closes the task itself, else by finishing the task here). Otherwise the
 * answer is recorded on the task, the acceptance saved (one rule: the answer is present), and the task finished against that
 * acceptance. Resolves null when the task is finished; otherwise the reason it was not, which the caller gives the task back with.
 */
export async function finishFromAnswer(call, settings, { job, read, logPath, at = new Date() }) {
  const words = settings.words;
  const file = resultFileOf(settings, job.handoff_id);
  let written = null;
  try { written = JSON.parse(readFileSync(file, 'utf8')); } catch { /* no readable result */ }
  const evidence = written?.evidence;
  if (!written || typeof written !== 'object' || Array.isArray(written) || typeof evidence !== 'string' || !evidence.trim()) return fill(words.answer_missing, { log: logPath });
  if (written.result === null || written.result === undefined) {
    job.cannot_do = true;
    return fill(words.answer_cannot_do, { why: evidence.trim().slice(0, 400) });
  }
  return finishWithAnswer(call, settings, { job, read, answer: written.result, evidence: { ref: file, observation: evidence.trim().slice(0, 2000) }, at });
}

/**
 * Hands a step's answer to the run that told it, by its road's command (tasks.checks_judged_by_their_run.roads[].answer_with:
 * command words with {run} and {step} from told_as.payload, the answer as standard input, actor_env naming the actor that
 * holds the task's claim). The run judges the step's checks on it and closes the step's task itself.
 * → null when the command ended well; otherwise the refusal words with the last said_chars of what it said.
 */
export function answerThroughItsRun(through, { read, answer, actor, words }) {
  const { run, step } = read?.told_as?.payload ?? {};
  if (typeof run !== 'string' || typeof step !== 'string') return Promise.resolve(fill(words.answer_refused, { why: 'the step names no run and step to hand its answer to' }));
  const [name, ...args] = through.command.map(part => fill(part, { run, step }));
  const program = isAbsolute(name) ? name : resolveProgram(name);
  if (!program) return Promise.resolve(fill(words.answer_not_finished, { why: programMissingWords(name) }));
  return new Promise(resolve => {
    let said = '';
    let settled = false;
    const settle = refusal => { if (!settled) { settled = true; resolve(refusal); } };
    const child = spawn(program, args, { env: { ...childEnv(), [through.actor_env]: actor }, stdio: ['pipe', 'pipe', 'pipe'], timeout: through.most_seconds * 1000 });
    const hear = chunk => { said = (said + chunk).slice(-through.said_chars); };
    child.stdout.on('data', hear);
    child.stderr.on('data', hear);
    child.stdin.on('error', () => {});
    child.on('error', error => settle(fill(words.answer_not_finished, { why: error.message })));
    child.on('close', (code, signal) => settle(code === 0 ? null : fill(words.answer_refused, { why: said.trim() || `${name} ended with ${signal ?? code}` })));
    child.stdin.end(JSON.stringify(answer));
  });
}

/**
 * Whether the run a step task came from still waits on that exact step, asked through its road's waits_with command
 * (tasks.checks_judged_by_their_run.roads[].waits_with: command words with {run} and {step}, answering the run as JSON with
 * `status` and `waiting[].step`, or as a list holding that one run). The run is the told_as payload's run: its id, or for an
 * engine run the object whose `run` is its id. → the words to park the task with when the run has ended or waits on other
 * steps; null when it waits on this step, when the road names no waits_with, or when the answer cannot be read (the AI's own
 * checks then hold).
 * Dec 14 2026: about 69 open step tasks on the Mac named steps their run no longer waited on (idea#again of run 1796177021);
 * each cost three AI starts and was refused by the run's own guard. Dec 16 2026: engine runs' steps had no such check, and 83
 * open steps of cancelled find-the-facts runs were open to any taker.
 */
export function stepNoLongerWaited(read, settings) {
  const through = roadOf(read, settings)?.waits_with;
  const { run: told, step } = read?.told_as?.payload ?? {};
  const run = typeof told === 'string' ? told : told?.run;
  if (!through || typeof run !== 'string' || typeof step !== 'string') return Promise.resolve(null);
  const [name, ...args] = through.command.map(part => fill(part, { run, step }));
  const program = isAbsolute(name) ? name : resolveProgram(name);
  if (!program) return Promise.resolve(null);
  return new Promise(resolve => {
    let said = '';
    const child = spawn(program, args, { env: childEnv(), stdio: ['ignore', 'pipe', 'ignore'], timeout: through.most_seconds * 1000 });
    child.stdout.on('data', chunk => { said += chunk; });
    child.on('error', () => resolve(null));
    child.on('close', code => {
      let kept = null;
      try { kept = code === 0 ? JSON.parse(said) : null; } catch { kept = null; }
      if (Array.isArray(kept)) kept = kept.length === 1 ? kept[0] : null;
      if (!kept || !Array.isArray(kept.waiting)) return resolve(null);
      const waits = kept.waiting.map(item => item?.step);
      resolve(waits.includes(step) ? null : fill(settings.words.step_not_waited, {
        run, step, status: String(kept.status ?? 'unknown'), waits: waits.length ? waits.join(', ') : 'nothing' }));
    });
  });
}

/** Finishes only an explicitly shaped answer task, after checking that exact schema and all existing refusal rules.
 *  The same check protects result-file delivery, chat replies and recovery before any answer/plan/finish mutation.
 *  Evidence is {ref, observation}. → refusal words, or null when finished. */
export async function finishWithAnswer(call, settings, { job, read, answer, evidence, at = new Date() }) {
  const words = settings.words;
  job.finish_pending = false;
  if (taskHasStop(read)) return fill(words.answer_refused, { why: 'the original task is explicitly stopped' });
  if ((read?.obligations ?? []).length) return fill(words.answer_refused, { why: 'the task names obligations that require their original consumer checks' });
  if (!read.asks?.submit) return fill(words.answer_refused, { why: 'the task names no submit shape to check the answer against' });
  // A refusal by the answer check names that check on the job, so a park it causes can be lifted by a newer check.
  const byCheck = why => { job.check_refused = ANSWER_CHECK; return fill(words.answer_refused, { why }); };
  const unchecked = cannotFinishHere(read, settings);
  if (unchecked) return unchecked === uncheckable(read.asks.submit) ? byCheck(unchecked) : fill(words.answer_refused, { why: unchecked });
  let issue;
  try { issue = answerIssue(answer, read.asks.submit); }
  catch (error) { if (error instanceof UnsupportedSchema) return byCheck(error.message); throw error; }
  if (issue) return byCheck(issue);
  const through = roadOf(read, settings)?.answer_with;
  if (through) return answerThroughItsRun(through, { read, answer, actor: job.agent_id, words });
  const outcome = requestedOutcome(read);
  if (!outcome) return fill(words.answer_refused, { why: 'the task names no outcome to check against' });
  const target = { type: settings.tasks.kind, id: job.handoff_id };
  const acceptance = { outcome, target, rules: [{ id: 'outcome', path: 'answer', required: true }] };
  const check = { target, outcome, checked_at: at.toISOString(), evidence: [evidence], obligations: [] };
  if (read.acceptance && !sameAcceptance(read.acceptance, acceptance)) return fill(words.answer_refused, { why: 'the saved acceptance requires its original consumer checks' });
  try {
    await call('/handoffs/answer', { handoff_id: job.handoff_id, agent_id: job.agent_id, taken_at: job.taken_at, answer });
    // A retry finds the acceptance an earlier attempt saved; a different saved acceptance is never replaced (the shared plan refuses it).
    if (!sameAcceptance(read.acceptance, acceptance)) await call('/handoffs/plan', { handoff_id: job.handoff_id, agent_id: job.agent_id, taken_at: job.taken_at, acceptance });
    await call('/handoffs/finish', { handoff_id: job.handoff_id, agent_id: job.agent_id, taken_at: job.taken_at, result: JSON.stringify(answer), check });
  } catch (error) {
    // The complete result is still on disk. A lost finish response must not release this exact claim and cause a new
    // AI to repeat the work; the ordinary recovery pass rereads the original task before retrying its completion.
    job.finish_pending = error.refused !== true && error.code !== 'tool_refused';
    return fill(words.answer_not_finished, { why: error?.message ?? String(error) });
  }
  return null;
}

/**
 * One pass: read the account's open work, plan, claim, start runs. → { agent_id, started: [...], left, runs: [Promise] }
 *   call(path, body) → the account's /mcp/api answer;  computer: this computer's name
 */
// `listed` (optional) is the open work already read this pass ({ work, agents }, listOpenWork), less what sorting closed.
// `locate` (optional, default resolveProgram) finds a command's program: an AI whose program it cannot find is not claimed
// for or run, and its card says so (see the invariant 7 above).
// Ends one run's use of its login: a refreshed login is written back to the vault first; if that fails the task says so and
// the login stays locked (it goes stale and is taken back later), so the new token is never lost.
/**
 * Whether the work this computer parked for review was parked only because its runs met spent logins: its record says
 * parked, and the record and every earlier attempt kept for it (`history`, the records' .history rows) ended at a usage
 * limit. Such a park asks no review, since no AI did any work on it; one real failure among the attempts keeps it parked.
 * Pure.
 */
// The identity of this computer's answer check (answer-shape.mjs's bytes, BLAKE3): kept on an attempt's record when that
// check refused the attempt's answer, so a task parked by an older check is resumed once the check is another.
export const ANSWER_CHECK = makeHashCodeHexFromBytes(readFileSync(new URL('./answer-shape.mjs', import.meta.url)));

/**
 * Whether work this computer parked for review was parked by its answer check, under a check that is not `check` (the one
 * this computer runs now): the refusal may have been the old check's, so the taker resumes it, once per check. A record
 * names the check that refused it (check_refused); one parked before records kept it is read from the reason the task was
 * given back with, and only an unchecked-keyword refusal counts, the one a newer check can lift. Nov 22 2026: an inventory
 * step stayed parked at 6:44 AM CST after three refusals for minItems, which dcab08064 then checked. Pure.
 */
export function parkedByAnOlderCheck(record, reason, check = ANSWER_CHECK) {
  if (!record?.parked || record.check_resumed === check) return false;
  if (typeof record.check_refused === 'string') return record.check_refused !== check;
  return /names the keyword "[^"]*", which this computer does not check/.test(String(reason ?? ''));
}

export function parkedOnlyByLimits(record, history = []) {
  if (!record?.parked || !record.limit_hit) return false;
  return history.filter(item => item.handoff_id === record.handoff_id).every(item => item.limit_hit === true);
}

/** A run that ended at its login's usage limit did no work, so it is not one of the task's attempts (tasks.max_attempts):
 * a pool whose logins hit their limits in turn never parks the task for review (Nov 22 2026: two tasks were parked at
 * 5:07 and 5:32 AM CST after runs that only met spent limits). Its record keeps the count it had before the run. */
function notAnAttempt(job, records) {
  job.executor_starts = Math.max(0, (job.executor_starts ?? 0) - 1);
  records.update(job.handoff_id, { executor_starts: job.executor_starts });
}

/** A run that wrote a null result with its evidence said the task cannot be done as it stands, and another attempt on the
 * same task sees the same facts. So it uses up the task's attempts (tasks.max_attempts): the release parks it at once
 * (Waiting, worker state blocked) with the evidence as its reason, and the attempt cap keeps it parked until the task itself
 * changes (its job contract) or is resumed after review. Dec 14 2026, 9:52 to 10:15 PM CST: a step whose accepted-questions
 * were empty was given back to To do and run again by Claude every 7 minutes. */
function cannotBeDone(job, records, settings) {
  job.executor_starts = Math.max(job.executor_starts ?? 0, settings.tasks.max_attempts);
  records.update(job.handoff_id, { executor_starts: job.executor_starts, cannot_do: true });
}

// Only a newly satisfied unchanged consumer rule can earn a productive continuation, once per original rule.
// Its proof is kept on the original task before the exact local receipt receives that allowance. Restart can
// replay the task proof without granting it twice. A changed note, wait alone or stdout reply earns nothing.
async function keepProductiveContinuation(call, settings, records, record, log) {
  if (!call.tasks || !record.worker_finishes || record.code !== 0 || record.progress_reviewed) return record;
  try {
    const answer = await call('/handoffs/keep-progress', { handoff_id: record.handoff_id, agent_id: record.agent_id, taken_at: record.taken_at });
    if (!answer || !Object.hasOwn(answer, 'progress')) throw new Error('The original consumer progress was not read.');
    const progress = answer.progress;
    const next = records.update(record.handoff_id, { progress_reviewed: true, progress_pending: false,
      ...(progress ? { productive_continuation: progress, executor_starts: Math.max(0, (record.executor_starts ?? 0) - 1) } : {}) });
    if (progress) log({ did: 'kept productive original continuation', handoff_id: record.handoff_id, met: progress.met });
    return next;
  } catch (error) {
    log({ did: 'original consumer progress awaits readback', handoff_id: record.handoff_id, error: String(error?.message ?? error) });
    return records.update(record.handoff_id, { progress_pending: true });
  }
}

function endLogin(auth, job, log, records) {
  try { auth.done(); }
  catch (error) {
    records.update(job.handoff_id, { login_write_pending: true });
    log({ did: 'login not written back', ai: job.ai_id, handoff_id: job.handoff_id, error: String(error?.message ?? error) });
  }
}

/** Reconcile this computer's durable receipts before any backlog listing or triage can fail. The original
 * claim key and timestamp remain the only authority to release it; a new worker's claim is never borrowed. */
export async function recoverOwnedRuns({ settings, call, log = () => {}, now = () => new Date() }) {
  const records = startedRecords(home(settings.state_folder));
  const nowIso = now().toISOString();
  for (const record of records.all().values()) {
    if (record.ended_at) await keepProductiveContinuation(call, settings, records, record, log);
  }
  // A transport loss may hide a still-running atomic take. Recover its original request key before deciding
  // whether this task was claimed; a fresh key could take it twice after a release or strand a late claim.
  for (const record of records.all().values()) {
    if (!record.claim_pending) continue;
    try {
      const taken = await call('/handoffs/take', { agent_id: record.agent_id, handoff_id: record.handoff_id, request_key: record.request_key, ...(record.acting_for ? { acting_for: record.acting_for } : {}), ...(record.recovery ? { recovery: record.recovery } : {}), ...(record.continuing ? { continuing: record.continuing } : {}) });
      if (taken.handoff && typeof taken.handoff.taken_at !== 'string') throw new Error('The recovered claim names no original taken_at.');
      // Keep the answer to the original take before releasing it. If this coordinator also disappears, the next one
      // still has the exact claim timestamp rather than a pending-release receipt that lost its ownership fence.
      const recovered = records.update(record.handoff_id, { claim_pending: false, ended_at: nowIso,
        release_pending: Boolean(taken.handoff), ...(taken.handoff ? { taken_at: taken.handoff.taken_at } : {}) });
      const released = !taken.handoff || await releaseHeld(call, settings, recovered);
      records.update(record.handoff_id, { claim_pending: false, ended_at: nowIso, release_pending: !released, ...(released ? { released_at: nowIso } : {}) });
    } catch (error) {
      // A take the task's own rule refuses (the task is settled, or no longer held) claimed nothing, as a first take refused so
      // is settled (runPass): the receipt ends with that refusal instead of asking again on every pass. Why (Dec 17 2026): one
      // receipt of a Not needed step logged 'claim recovery pending' 751 times, about every 80 s, for days.
      if (error?.refused === true) {
        records.update(record.handoff_id, { claim_pending: false, ended_at: nowIso, refused: String(error.message) });
        log({ did: 'claim recovery settled: the task refuses the take', handoff_id: record.handoff_id, error: String(error.message) });
        continue;
      }
      log({ did: 'claim recovery pending', handoff_id: record.handoff_id, error: String(error?.message ?? error) });
    }
  }
  // Recover orphaned claims before listing the backlog: a large account may fail
  // that read while these dead runs still occupy every available slot.
  for (const record of records.all().values()) {
    if (!record.ended_at && !record.claim_pending && (record.pid ? !alive(record.pid) : now().getTime() - Date.parse(record.started_at) > STARTING_MS))
      records.update(record.handoff_id, { ended_at: nowIso, lost: true });
  }
  for (const record of records.all().values()) {
    // Only outputs bound to this attempt before the launch gate opened are eligible. A lost claim's typed result
    // carries its own evidence; an unstructured chat reply additionally needs the kept successful exit. Old receipts
    // and unfinished chat text never acquire invented success, and the existing answer/consumer checks still apply.
    const claimedResult = record.mode === 'claim' && record.result_file === resultFileOf(settings, record.handoff_id);
    const turn = record.mode === 'turn' && !record.worker_finishes && record.code === 0 && record.turn_context;
    if (!call.tasks || !record.ended_at || record.released_at || !record.pid || (!claimedResult && !turn)
      || (!record.lost && !record.final_read_pending && !record.answer_pending && record.code !== 0)) continue;
    let read;
    try {
      const answer = await call('/handoffs/read', { handoff_id: record.handoff_id });
      if (!answer || !Object.hasOwn(answer, 'handoff')) throw new Error('The original task was not read.');
      read = answer.handoff;
      if (read !== null && (!read || typeof read.state !== 'string')) throw new Error('The original task state is unreadable.');
      if (read?.state !== 'taken' || !sameClaim(read, record)) {
        records.update(record.handoff_id, { answer_pending: false });
        continue;
      }
      const job = { ...record };
      const refusal = claimedResult
        ? await finishFromAnswer(call, settings, { job, read, logPath: record.log, at: now() })
        : await finishTurn(call, settings, { job: Object.assign(job, turn), read,
          out: readFileSync(turn.out, 'utf8'), outPath: turn.out, logPath: record.log, computer: turn.computer, at: now() });
      if (job.finish_pending) throw new Error('The original result awaits its finish readback.');
      if (refusal === null) {
        const finished = (await call('/handoffs/read', { handoff_id: record.handoff_id }))?.handoff;
        if (finished?.state !== 'finished') throw new Error('The original result has no accepted finish readback.');
        records.update(record.handoff_id, { answer_pending: false, final_read_pending: false,
          release_pending: false, released_at: nowIso, finished_at: nowIso, finalization_pending: false });
        log({ did: 'finished from kept result', handoff_id: record.handoff_id });
      } else records.update(record.handoff_id, { answer_pending: false, recovery_because: refusal,
        ...(job.check_refused ? { check_refused: job.check_refused } : {}) });
    } catch {
      records.update(record.handoff_id, { answer_pending: true, release_pending: false });
      log({ did: 'kept result awaits completion', handoff_id: record.handoff_id });
    }
  }
  for (const record of records.all().values()) {
    // Claims and turns are taken by this computer, so a lost or unreleased one is given back by it.
    // An ended receipt is itself a durable unfinished finalization: the coordinator may have stopped after keeping
    // the exit but before setting a later release flag. Older receipts have no explicit finalization marker. Recover
    // their exact claim too, after the kept-result and original-consumer checks above, before any backlog read.
    const endedUnsettled = call.tasks && record.ended_at && !record.released_at && !record.finished_at
      && typeof record.taken_at === 'string' && Number.isFinite(Date.parse(record.taken_at));
    if (record.claim_pending || record.answer_pending || record.progress_pending
      || (!record.lost && !record.release_pending && !endedUnsettled)
      || (record.released_at && !record.release_pending) || (record.mode !== 'claim' && record.mode !== 'turn')) continue;
    // Publish the exact unfinished recovery before the account call, including when a previous helper only kept
    // ended_at. Losing this coordinator or the release response then leaves the same claim for the next pass.
    records.update(record.handoff_id, { release_pending: true });
    if (await releaseHeld(call, settings, record, record.recovery_because)) {
      records.update(record.handoff_id, { released_at: nowIso, release_pending: false, final_read_pending: false, finalization_pending: false });
      log({ did: record.lost ? 'released lost run' : 'released pending run', handoff_id: record.handoff_id });
    } else records.update(record.handoff_id, { release_pending: true });
  }
}

/** The configured AI cannot start before its PID is durably attached to the original task. The short shell is
 * replaced by that same AI (exec preserves its PID); it is not another worker or supervisor. If the coordinator
 * disappears before releasing the private pipe, EOF exits the gate without running the program. */
export function spawnAfterReceipt(program, args, options, keep) {
  const child = spawn('/bin/sh', ['-c', 'IFS= read -r ready <&3 || exit 125\n[ "$ready" = go ] || exit 125\nexec 3<&-\nexec "$@"', 'task-launch', program, ...args],
    // Its own process group (detached), so a restart of this taker (launchd ends the taker's whole group) leaves the run
    // going; the next taker keeps it by its live pid (a record is lost only when its pid has ended) and recovers it from its
    // kept result when it ends. Why (Dec 17 2026): two place moves, at 11:47 AM and 12:05 PM CST, each ended every run going.
    { ...options, detached: true, stdio: [...options.stdio, 'pipe'] });
  if (!child.pid) return child;
  const gate = child.stdio[3];
  gate.on('error', () => {});
  try {
    keep(child);
    gate.end('go\n');
  } catch (error) {
    gate.destroy();
    child.kill('SIGTERM');
    throw error;
  }
  return child;
}

export async function runPass({ settings, call, computer, log = () => {}, now = () => new Date(), spawnRun = spawnAfterReceipt, knownAgents = null, onlyHandoffId = null, alreadyPublished = false, listed = null, locate = resolveProgram, checkConnection = preflightTrillion, measure = measureHeadroom, measureRun = measureRunMemory }) {
  const folder = home(settings.state_folder);
  const records = startedRecords(folder);
  const ai = chosenAi(settings);
  const agent_id = `${call.tasks ? 'ai:' : ''}${takerCard(settings, computer).agent_id}`;
  const nowIso = now().toISOString();
  await recoverOwnedRuns({ settings, call, log, now });
  const open = [];
  const listedCards = new Map();
  let listedAgents = [];
  let after = null;
  // One announced task is read by its id, never by listing every open task (2026-10-07: each announced chat task listed
  // all 3,646 open tasks, 73 pages, about three page calls a second on the busiest account). A chat's task is given back
  // to its chat by the agent cards, which the first page of open work carries; one page is read for them only when
  // the caller has none.
  const named = onlyHandoffId ? (await call('/handoffs/read', { handoff_id: onlyHandoffId })).handoff : null;
  if (onlyHandoffId) {
    if (named) open.push(named);
    if (named?.input?.arrived?.source_id && !(Array.isArray(knownAgents) && knownAgents.length)) {
      const first = await call('/handoffs/open-page', { limit: 1, agent_scope: 'work', handoff_id: onlyHandoffId });
      if (!Array.isArray(first?.agents)) throw new Error('The account did not return its agents.');
      listedAgents = first.agents;
    }
  } else if (listed) {
    open.push(...listed.work);
    listedAgents = listed.agents;
  } else do {
    const page = await readPage(call, { after, limit: 50, agent_scope: 'work' }, { backoff_seconds: settings.page_retry?.backoff_seconds });
    if (!Array.isArray(page?.work) || !Array.isArray(page.agents)) throw new Error('The account did not return its open work.');
    open.push(...page.work);
    for (const card of page.agents) listedCards.set(card.agent_id, card);
    listedAgents = [...listedCards.values()];
    after = page.next_after ?? null;
  } while (after);
  const selected = onlyHandoffId ? open.filter(item => item.handoff_id === onlyHandoffId) : open;
  const agents = Array.isArray(knownAgents) && knownAgents.length ? knownAgents : listedAgents;
  const started = records.all();
  // An older helper could leave an ended source-chat run held and blocked by its
  // own error report. Give that exact attempt back; its local retry count remains.
  for (const item of selected) {
    const record = started.get(item.handoff_id);
    if (item.state !== 'taken' || record?.mode !== 'chat' || !record.ended_at) continue;
    try {
      const current = (await call('/handoffs/read', { handoff_id: item.handoff_id })).handoff;
      if (current?.taken_by !== record.agent_id || !current.in_the_way?.includes(record.log)
        || Date.parse(current.taken_at) > Date.parse(record.ended_at)) continue;
      await call('/handoffs/in-the-way', { handoff_id: item.handoff_id, agent_id: record.agent_id,
        generation: current.generation, in_the_way: null });
      await call('/handoffs/release', { handoff_id: item.handoff_id, agent_id: record.agent_id,
        generation: current.generation, because: `The source chat run ended; its log is ${record.log}.` });
      item.state = 'open'; item.in_the_way = null; item.taken_by = null;
    } catch { /* A newer holder wins; the next account read decides. */ }
  }
  const nowMs = now().getTime();
  const retryAfterMinutes = settings.retry_unfinished_minutes ?? [0, 1, 5];
  const attempts = new Map();
  const executions = new Map();
  for (const item of selected) {
    // Work this computer parked only because its runs met spent logins is resumed by the taker itself (its own id, which
    // the task's rule allows the holder of the continuation), so it is taken again once a login has room (Nov 22 2026:
    // two tasks were parked at 5:07 and 5:32 AM CST after runs that only met spent limits).
    if (call.tasks && item.state === 'blocked' && item.continuation?.owner === agent_id && parkedOnlyByLimits(started.get(item.handoff_id), records.history())) {
      try {
        await call('/handoffs/resume', { handoff_id: item.handoff_id, agent_id, because: settings.words.resumed_after_limits });
        log({ did: 'resumed work parked only by spent logins', handoff_id: item.handoff_id });
      } catch (error) { log({ did: 'resume of work parked by spent logins waits', handoff_id: item.handoff_id, error: String(error?.message ?? error) }); }
      continue;
    }
    // Work parked because the answer check refused it, under a check this computer no longer runs, is resumed by the taker
    // itself once per check (parkedByAnOlderCheck); a park under the check it runs now stays for review.
    if (call.tasks && item.state === 'blocked' && item.continuation?.owner === agent_id && parkedByAnOlderCheck(started.get(item.handoff_id), item.continuation?.reason)) {
      const was = started.get(item.handoff_id).check_refused ?? 'an earlier one';
      try {
        await call('/handoffs/resume', { handoff_id: item.handoff_id, agent_id, because: fill(settings.words.resumed_after_check_change, { was, now: ANSWER_CHECK }) });
        records.update(item.handoff_id, { check_resumed: ANSWER_CHECK });
        log({ did: 'resumed work parked by an older answer check', handoff_id: item.handoff_id, was, now: ANSWER_CHECK });
      } catch (error) { log({ did: 'resume of work parked by an older answer check waits', handoff_id: item.handoff_id, error: String(error?.message ?? error) }); }
      continue;
    }
    if (item.state !== 'open' && !(call.tasks && item.state === 'taken')) continue;
    const record = started.get(item.handoff_id);
    const attempt = record?.attempt ?? 1;
    const reviewed = call.tasks && (record?.executor_starts ?? 0) >= settings.tasks.max_attempts
      && typeof item.resumed?.words === 'string' && item.resumed.words.trim()
      && Date.parse(item.resumed.at) > Date.parse(record.ended_at);
    const revised = reviewed || record?.job_contract && JSON.stringify(record.job_contract) !== JSON.stringify(taskContract(item, settings));
    if (call.tasks && (record?.executor_starts ?? 0) >= settings.tasks.max_attempts && !revised) {
      if (item.state === 'open' && item.continuation?.owner === agent_id) {
        try { await call('/handoffs/release', { handoff_id: item.handoff_id, agent_id, taken_at: record.taken_at, because: settings.tasks.review_action, park: true }); } catch { /* The next pass retains the cap and retries the canonical park. */ }
      }
      continue;
    }
    if (record?.claim_pending || record?.release_pending || record?.answer_pending || record?.progress_pending || !record?.ended_at || (!call.tasks && attempt >= retryAfterMinutes.length) || nowMs - Date.parse(record.ended_at) < retryAfterMinutes[Math.min(attempt, retryAfterMinutes.length - 1)] * 60_000) continue;
    if (record.parked && record.parked_move === item.last_move?.key) continue;
    executions.set(item.handoff_id, revised ? 0 : record.executor_starts ?? (record.pid ? attempt : 0));
    attempts.set(item.handoff_id, revised ? 1 : attempt + 1);
  }
  // Jobs stopped while the account was busy are released as soon as it answers again.
  for (const record of started.values()) {
    if (!record.release_pending || record.claim_pending || record.answer_pending || record.progress_pending) continue;
    if (await releaseHeld(call, settings, record)) { records.update(record.handoff_id, { release_pending: false, released_at: nowIso }); log({ did: 'released', handoff_id: record.handoff_id }); }
  }
  const current = records.all();
  const headroom = measure();
  // What one run costs, learned from the rise of the load after earlier starts (footprintAfter), kept in the state folder's
  // footprint file with its samples and the start marks still settling; a run's memory from the runs going now.
  const footprintFile = join(folder, 'footprint.json');
  const keepFootprint = state => { mkdirSync(folder, { recursive: true }); writeFileSync(footprintFile, JSON.stringify(state)); };
  const learned = footprintAfter({ kept: (() => { try { return JSON.parse(readFileSync(footprintFile, 'utf8')); } catch { return null; } })(),
    measured: headroom, memory: measureRun([...current.values()].filter(record => !record.ended_at).map(record => record.pid)),
    now: now().getTime(), rules: settings.footprint });
  keepFootprint(learned.kept);
  const footprint = learned.footprint;
  const unseen = runsTheLoadDoesNotShowYet(current.values(), settings.footprint.settle_seconds, now().getTime());
  const chats = findChats(settings, new Set(selected.map(item => turnOf(settings, item) ?? item.input?.arrived?.source_id).filter(Boolean)), now().getTime());
  // What the triage step (harness/triage-open-work.mjs) sorted, when this computer sorts work before running it.
  const triaged = settings.triage && !call.tasks ? readTriaged(folder) : null;
  // An AI whose program is not installed where Trillion looks is neither claimed for nor run. Its trouble says which program
  // and the folders tried (words.program_missing_trouble), the card shows it, and it clears once the program is found.
  const runnable = row => programReady(row, locate);
  const card = () => ({ ...takerCard(settings, computer, now().toISOString(), runnable), agent_id });
  const republish = () => call('/agents/publish', card()).catch(() => {});
  const trouble = (ai_id, what) => {
    noteTrouble(settings, ai_id, what, now().toISOString());
    settings.trouble = Object.fromEntries(Object.entries(settings.trouble ?? {}).filter(([id]) => id !== ai_id).concat(what === null ? [] : [[ai_id, { at: now().toISOString(), what }]]));
  };
  let programChanged = false;
  for (const id of orderOf(settings)) {
    const row = settings.ais.find(item => item.id === id);
    if (!row) continue;
    const words = programMissingWords(row.command[0]);
    const had = settings.trouble?.[id]?.what === words;
    if (!runnable(row) && !had) { trouble(id, words); programChanged = true; }
    else if (runnable(row) && had) { trouble(id, null); programChanged = true; }
  }
  if (programChanged) await republish();
  const liveChats = liveActorChats(settings, new Set(selected.flatMap(item => [...(item.assignees ?? []), ...(item.taken_by ? [item.taken_by] : [])])), now().getTime());
  const planned = plan({ open: selected, agents, settings, started: new Map([...current].filter(([id]) => !attempts.has(id))), headroom, footprint, unseen, chats, agent_id, computer, now: nowIso, triaged, runnable, liveChats });
  log({ did: 'planned', open: selected.length, headroom, footprint, unseen, starting: planned.start.map(job => job.handoff_id), left: planned.left });
  // A workflow step with no asks is left for its workflow's owner, and said once: its mark in the state folder's unasked/.
  for (const item of selected.filter(row => unaskedStep(row, settings))) {
    if (markOnce(join(folder, 'unasked'), item.handoff_id)) log({ did: 'left a workflow step with no asks for its owner', handoff_id: item.handoff_id, title: item.title ?? null });
  }
  // The card is what makes this taker addressable (give --to refuses an id the store holds no record for) and ready (its
  // live.seen_at): it is published before work starts, and on any pass where it is older than card.refresh_minutes. Published
  // only when work started, a new computer could never be handed its first work: the always-on's taker planned every minute
  // from 4:16 AM CST Nov 22 2026 with no card in the store. A due refresh that fails is logged and tried on the next pass.
  const cardFile = join(folder, settings.card.file);
  const cardAt = (() => { try { return Date.parse(JSON.parse(readFileSync(cardFile, 'utf8')).at); } catch { return NaN; } })();
  const starting = planned.start.some(job => job.mode === 'claim' || job.mode === 'turn');
  const cardDue = !(now().getTime() - cardAt < settings.card.refresh_minutes * 60_000);
  if (!alreadyPublished && (starting || cardDue)) {
    try {
      await call('/agents/publish', card());
      mkdirSync(folder, { recursive: true });
      writeFileSync(cardFile, JSON.stringify({ at: now().toISOString() }));
    } catch (error) {
      if (starting) throw error;
      log({ did: 'card not published', error: String(error?.message ?? error) });
    }
  }
  const runs = [];
  const begun = [];
  // Whatever rests an AI or goes wrong with it is shown in Trillion at once: the taker's card is published again with it
  // (takerCard), and a failed publish is left to the next pass, which publishes whatever is then true.
  const rest = (ai_id, until, because) => {
    restAi(settings, ai_id, until, because);
    settings.resting = { ...settings.resting, [ai_id]: until };
    settings.resting_because = { ...settings.resting_because, [ai_id]: because };
    log({ did: 'rested', ai: ai_id, until, because });
  };
  // A run that could not start (the system refused, or its program went missing): the task is given back, the AI does not
  // rest (nothing says its budget is spent), and why is on the card (`what`, the words the card shows).
  const failedToStart = async (job, error, what = fill(settings.words.start_failed_trouble, { error: error?.message ?? error })) => {
    trouble(job.ai_id, what);
    records.update(job.handoff_id, { ended_at: now().toISOString(), code: null, start_failed: what,
      ...(call.tasks ? { finalization_pending: true } : {}) });
    const released = await releaseHeld(call, settings, job, fill(settings.words.released_start_failed, { ai: job.ai_id, error: error?.message ?? error }));
    if (!released) records.update(job.handoff_id, { release_pending: true });
    log({ did: 'AI could not start', ai: job.ai_id, handoff_id: job.handoff_id, error: String(error?.message ?? error), released });
    await republish();
    return { handoff_id: job.handoff_id, code: null, finished: false, started: false, released };
  };
  let connectionChecked = null;
  // The planned starts are claimed at once, each by its own async run of the steps below, so a pass takes the time of one
  // claim, not one claim after another (Dec 17 2026: 186 planned starts were claimed about 15 s apart). What starts was
  // admitted by plan, one run at a time and synchronously, each at its cost on top of the measured load and every run the
  // load does not show yet; nothing is measured again in here, where every start would read the load before any had begun
  // (Dec 17 2026: 66 starts each read 1.42 per core, and the load reached 23 per core). Its login is taken in one synchronous
  // step, so two never take the same one.
  await Promise.all(planned.start.map(async job => {
    job.attempt = attempts.get(job.handoff_id) ?? 1;
    job.executor_starts = executions.get(job.handoff_id) ?? 0;
    // A later attempt may need a larger context/model for the same exact chat.
    // The choice is data on that chat row; the handoff and session IDs stay fixed.
    const chat = job.mode === 'chat' ? chatOf(settings, job.source_id) : null;
    if ((attempts.get(job.handoff_id) ?? 1) > 1 && chat?.row.retry_command) {
      job.command = chat.row.retry_command.map(part => fill(part, { session: chat.session, prompt: job.prompt }));
    }
    // The program is found by the same rule as the planning (resolveProgram); one that went missing since is a wall too.
    const program = locate(job.command[0]);
    if (!program) {
      const what = programMissingWords(job.command[0]); trouble(job.ai_id, what); await republish();
      log({ did: 'AI could not start', ai: job.ai_id, handoff_id: job.handoff_id, error: what, released: true });
      return;
    }
    // One successful initialize proves the exact bridge all runs in this pass receive. This happens before the local
    // record and before /handoffs/take, so an authentication failure cannot consume a slot or hold a task.
    if (settings.work_mcp) {
      connectionChecked ??= Promise.resolve().then(() => checkConnection(settings));
      try { await connectionChecked; }
      catch (error) {
        const what = fill(settings.words.mcp_unavailable_trouble, { error: error?.message ?? error });
        trouble(job.ai_id, what); await republish();
        log({ did: 'Trillion MCP unavailable before claim', ai: job.ai_id, handoff_id: job.handoff_id, error: String(error?.message ?? error) });
        return;
      }
    }
    if (attempts.has(job.handoff_id) && records.all().has(job.handoff_id)) {
      try { records.rearm(job.handoff_id); } catch { log({ did: 'already starting here', handoff_id: job.handoff_id }); return; }
    }
    // The AI's login (ai_auth) is taken before the claim, so a run that finds every login in use leaves the task untaken.
    let auth;
    try { auth = acquireAiAuth(settings.ai_auth?.[job.ai_id], { folder, runId: randomUUID(), vault: settings.vault, staleMs: Number.isFinite(settings.run_timeout_minutes) && settings.run_timeout_minutes > 0 ? settings.run_timeout_minutes * 2 * 60000 : Infinity, resting: settings.resting, now: nowIso }); }
    catch (error) { log({ did: 'AI login unavailable', ai: job.ai_id, handoff_id: job.handoff_id, error: String(error?.message ?? error) }); return; }
    if (!auth) {
      // Not taken: every login rests (it waits for the earliest reset) or every free one is held by another run.
      const pool = restingLogins(settings.ai_auth?.[job.ai_id], settings.resting, nowIso);
      log(pool.all ? { did: 'every login rests', ai: job.ai_id, handoff_id: job.handoff_id, until: pool.earliest } : { did: 'waiting for a free login', ai: job.ai_id, handoff_id: job.handoff_id });
      return;
    }
    // The login a limit rests is the one this run used; an AI on its own sign-in rests under its own id.
    job.rests_as = auth.login ?? job.ai_id;
    // A job this computer already started keeps its record; the login taken for it is let go at once, never held until it
    // goes stale (Nov 22 2026, 5:45 AM CST: one such login stayed locked with no run for its whole stale time).
    const actingFor = job.acting_for ?? null;
    const claimPending = call.tasks && (job.mode === 'claim' || job.mode === 'turn');
    if (!records.claim({ handoff_id: job.handoff_id, mode: job.mode, source_id: job.fresh ? null : job.source_id ?? null, agent_id: job.agent_id, started_at: nowIso, attempt: attempts.get(job.handoff_id) ?? 1, request_key: randomUUID(), ...(claimPending ? { claim_pending: true } : {}), ...(actingFor ? { acting_for: actingFor } : {}), ...(job.recovery ? { recovery: job.recovery } : {}), ...(job.continuing ? { continuing: job.continuing } : {}), ...(job.worker_finishes ? { worker_finishes: true } : {}), ...(job.job_contract ? { job_contract: job.job_contract } : {}), ...(job.giver_waits ? { giver_waits: true } : {}), executor_starts: job.executor_starts })) { log({ did: 'already started here', handoff_id: job.handoff_id }); endLogin(auth, job, log, records); return; }
    // A claim and a turn are taken by this computer before they run; a chat's handed work is taken by the chat itself.
    if (job.mode === 'claim' || job.mode === 'turn') {
      let taken;
      try { taken = await call('/handoffs/take', { agent_id, handoff_id: job.handoff_id, ...(actingFor ? { acting_for: actingFor } : {}), ...(job.recovery ? { recovery: job.recovery } : {}), ...(job.continuing ? { continuing: job.continuing } : {}), ...(call.tasks ? { request_key: records.all().get(job.handoff_id).request_key } : {}) }); }
      catch (error) {
        records.update(job.handoff_id, { ended_at: nowIso, refused: error.message, ...(call.tasks ? { claim_pending: !error.refused } : {}) });
        log({ did: 'not taken', handoff_id: job.handoff_id, note: error.message });
        endLogin(auth, job, log, records);
        return;
      }
      if (!taken.handoff) { records.update(job.handoff_id, { ended_at: nowIso, refused: taken.note ?? 'not taken', ...(call.tasks ? { claim_pending: false } : {}) }); log({ did: 'not taken', handoff_id: job.handoff_id, note: taken.note }); endLogin(auth, job, log, records); return; }
      if (call.tasks) {
        job.taken_at = taken.handoff.taken_at;
        // The shared take may legitimately return a newer original than this pass planned. Never launch the old
        // prompt/admission with its newer claim: keep the exact fence, return it through the existing owner route,
        // and let a later pass plan the current outcome, obligations and acceptance. Formatting is not a revision.
        if (job.worker_finishes && job.job_contract
          && JSON.stringify(canonical(job.job_contract)) !== JSON.stringify(canonical(taskContract(taken.handoff, settings)))) {
          const because = 'The original task contract changed between planning and its accepted claim; read and plan the current original before execution.';
          records.update(job.handoff_id, { claim_pending: false, taken_at: job.taken_at, ended_at: now().toISOString(),
            refused: because, release_pending: true, finalization_pending: true });
          const released = await releaseHeld(call, settings, job, because);
          if (released) records.update(job.handoff_id, { released_at: now().toISOString(), release_pending: false, finalization_pending: false });
          endLogin(auth, job, log, records);
          log({ did: 'original changed before execution', handoff_id: job.handoff_id, released });
          runs.push(Promise.resolve({ handoff_id: job.handoff_id, code: null, finished: false, started: false, released }));
          return;
        }
        // A step its run no longer waits on cannot be answered: no AI starts, and it is parked with the run's own words.
        const unwaited = job.mode === 'claim' ? await stepNoLongerWaited(taken.handoff, settings) : null;
        if (unwaited) {
          cannotBeDone(job, records, settings);
          records.update(job.handoff_id, { claim_pending: false, taken_at: job.taken_at, ended_at: now().toISOString(),
            refused: unwaited, release_pending: true });
          const released = await releaseHeld(call, settings, job, unwaited);
          if (released) records.update(job.handoff_id, { released_at: now().toISOString(), release_pending: false });
          endLogin(auth, job, log, records);
          log({ did: 'its run no longer waits on this step', handoff_id: job.handoff_id, released });
          runs.push(Promise.resolve({ handoff_id: job.handoff_id, code: null, finished: false, started: false, released }));
          return;
        }
        const earlierPrompt = job.prompt;
        job.prompt = fill(job.prompt, { taken_at: job.taken_at });
        // The planner had already filled the command. Bind the actual claim in both transports, not only job.prompt.
        job.command = job.command.map(part => part.replaceAll(earlierPrompt, job.prompt));
        if (job.stdin !== undefined) job.stdin = job.stdin.replaceAll(earlierPrompt, job.prompt);
        const context = job.mode === 'claim' ? workflowContextOf(taken.handoff, settings) : null;
        const original = job.worker_finishes && settings.tasks_store && settings.tasks.execution_context
          ? { protocol: settings.tasks.execution_context.protocol, store: settings.tasks_store } : null;
        const receipt = records.update(job.handoff_id, { claim_pending: false, taken_at: job.taken_at,
          ...(context ? { workflow_context: context } : {}), ...(original ? { original_task_context: original } : {}) });
        const admission = context ?? original;
        if (admission) job.execution_env = { [settings.tasks.execution_context.environment]: JSON.stringify({
          protocol: admission.protocol, receipt: records.file(job.handoff_id), request_key: receipt.request_key,
        }) };
      }
    }
    const logPath = join(folder, 'runs', `${call.tasks ? encodeURIComponent(job.handoff_id) : job.handoff_id}.log`);
    mkdirSync(join(folder, 'runs'), { recursive: true });
    try { job.command = withWorkMcp(job, job.command, settings, folder); }
    catch (error) { endLogin(auth, job, log, records); runs.push(failedToStart(job, error)); return; }
    if (call.tasks) { mkdirSync(join(folder, 'results'), { recursive: true }); try { unlinkSync(resultFileOf(settings, job.handoff_id)); } catch { /* none from an earlier run */ } }
    if (call.tasks && job.worker_finishes) {
      try {
        const observed = await call('/handoffs/consumer-progress', { handoff_id: job.handoff_id, agent_id: job.agent_id, taken_at: job.taken_at });
        records.update(job.handoff_id, { consumer_baseline: observed?.progress ?? null });
      } catch (error) { log({ did: 'original consumer baseline unavailable', handoff_id: job.handoff_id, error: String(error?.message ?? error) }); }
    }
    const out = openSync(logPath, 'a');
    // A turn's standard output is its reply (and, for a new chat, its session), kept apart from the log; its errors go to the log.
    const replyPath = job.mode === 'turn' ? join(folder, 'runs', `${encodeURIComponent(job.handoff_id)}.out`) : null;
    const replyOut = replyPath ? openSync(replyPath, 'w') : out;
    let child;
    const executionEnv = { ...childEnv(), ...(job.env ?? {}), ...auth.env };
    // A helper started inside another task must never inherit that task's admission to a different claim.
    if (settings.tasks?.execution_context?.environment) delete executionEnv[settings.tasks.execution_context.environment];
    Object.assign(executionEnv, job.execution_env ?? {});
    let startedKept = false;
    const keepStarted = spawned => {
      if (spawned.pid) job.executor_starts += 1;
      records.update(job.handoff_id, { pid: spawned.pid, log: logPath, executor_starts: job.executor_starts,
        ...(call.tasks && job.mode === 'claim' ? { result_file: resultFileOf(settings, job.handoff_id) } : {}),
        ...(call.tasks && job.mode === 'turn' ? { turn_context: { source_id: job.source_id, fresh: job.fresh,
          session: job.session, out: replyPath, computer } } : {}) });
      startedKept = true;
    };
    try { child = spawnRun(program, job.command.slice(1), { cwd: job.cwd, env: executionEnv, stdio: [job.stdin === undefined ? 'ignore' : 'pipe', replyOut, out] }, keepStarted); } catch (error) {
      closeSync(out);
      if (replyPath) closeSync(replyOut);
      endLogin(auth, job, log, records);
      runs.push(failedToStart(job, error));
      return;
    }
    closeSync(out);
    if (replyPath) closeSync(replyOut);
    // A turn's words go in on standard input (turn.stdin), so no word of the person's is ever read as an argument.
    if (job.stdin !== undefined) { child.stdin?.on?.('error', () => {}); child.stdin?.end?.(job.stdin); }
    // A program that cannot be started (not found) never gets a pid: the error comes as an event, then it closes.
    let startError = null;
    // Injected test launchers may return without using the admission callback. The production launcher always keeps
    // the receipt before its pipe opens; retain this seam for harmless fixture children and failed shell starts.
    if (!startedKept) keepStarted(child);
    log({ did: 'started', handoff_id: job.handoff_id, mode: job.mode, pid: child.pid });
    begun.push(job.handoff_id);
    // While the run is alive the account is looked at every busy.check_every_seconds; when it keeps answering busy
    // (busy.tries checks in a row, each already sent again on busy.backoff_seconds), the run is stopped and the task
    // released at once, so an AI never burns its budget against an account that cannot answer it.
    let busyChecks = 0;
    let stoppedBusy = false;
    let stoppedTimeout = false;
    let checking = false;
    let stoppedClaim = false;
    // Only a requested finite positive deadline ends useful work by time. The current-claim and stop watcher remains active.
    const deadlineMinutes = settings.run_timeout_minutes;
    const deadline = Number.isFinite(deadlineMinutes) && deadlineMinutes > 0 ? setTimeout(() => {
      stoppedTimeout = true;
      log({ did: 'stopped, AI run timed out', handoff_id: job.handoff_id, pid: child.pid });
      child.kill('SIGTERM');
    }, deadlineMinutes * 60_000) : null;
    const watch = setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        const current = (await call('/handoffs/read', { handoff_id: job.handoff_id }))?.handoff;
        busyChecks = 0;
        if (call.tasks && !stoppedClaim && (current?.state !== 'taken' || !sameClaim(current, job))) {
          stoppedClaim = true;
          log({ did: 'stopped, claim ended or changed', handoff_id: job.handoff_id, pid: child.pid });
          child.kill('SIGTERM');
        }
      } catch (error) {
        if (!isBusy(error)) return;
        busyChecks += 1;
        if (busyChecks >= settings.busy.tries && !stoppedBusy) { stoppedBusy = true; log({ did: 'stopped, account busy', handoff_id: job.handoff_id, pid: child.pid }); child.kill('SIGTERM'); }
      } finally { checking = false; }
    }, settings.busy.check_every_seconds * 1000);
    watch.unref?.();
    runs.push(new Promise(resolve => {
      child.on('close', code => resolve(code));
      child.on('error', error => { if (!child.pid) { startError = error; resolve(null); } });
    }).then(async code => {
      clearTimeout(deadline);
      clearInterval(watch);
      endLogin(auth, job, log, records);
      if (startError) return failedToStart(job, startError);
      records.update(job.handoff_id, { ended_at: now().toISOString(), code, ...(call.tasks ? { finalization_pending: true } : {}),
        ...(stoppedBusy ? { stopped_busy: true } : {}), ...(stoppedTimeout ? { stopped_timeout: true } : {}) });
      let said = '';
      try { said = tailOf(logPath, 20000); } catch { /* no words kept */ }
      // A turn's own words (its standard output) may be where it says it reached its limit.
      if (replyPath) { try { said = `${said}\n${tailOf(replyPath, 20000)}`; } catch { /* nothing said */ } }
      // A line of the run's words that says it reached its limit, for the reason shown beside the rest.
      const limitLine = () => (providerErrorLines(said).find(line => reachedLimit(settings, line)) ?? '').trim().slice(0, 200);
      // A run that timed out is NOT a reason to rest its AI (2026-10-08: Codex was rested 6h for a timeout caused by
      // the Trillion account erroring, not by Codex): it rests only when its own words say it reached its limit, until
      // the reset they name. Otherwise why it was stopped is kept and shown on the card.
      if (stoppedTimeout) {
        const limited = reachedLimit(settings, said);
        if (limited) { rest(job.rests_as, restUntil(settings, said, now().getTime()), fill(settings.words.rested_because, { said: limitLine() })); notAnAttempt(job, records); }
        else trouble(job.ai_id, fill(settings.words.timed_out_trouble, { minutes: settings.run_timeout_minutes ?? 30 }));
        const released = await releaseHeld(call, settings, job, limited
          ? fill(settings.words.released_limit, { ai: job.rests_as, until: settings.resting[job.rests_as] })
          : fill(settings.words.released_timeout, { minutes: settings.run_timeout_minutes ?? 30, log: logPath, computer }));
        if (!released) records.update(job.handoff_id, { release_pending: true });
        log({ did: released ? 'released timed out run' : 'timed out run awaits release', handoff_id: job.handoff_id, ai: job.ai_id, rested: limited });
        await republish();
        return { handoff_id: job.handoff_id, code, finished: false, timeout: true, released };
      }
      if (stoppedBusy) {
        const released = await releaseHeld(call, settings, job);
        if (!released) records.update(job.handoff_id, { release_pending: true });
        log({ did: released ? 'released' : 'release waits for the account', handoff_id: job.handoff_id, code });
        return { handoff_id: job.handoff_id, code, finished: false, released };
      }
      // A run the provider refused its login itself (login_refused.patterns) rests that login for login_refused.rest_hours and
      // keeps one finding on the board for it; the task is given back without counting an attempt, and no further task runs
      // on that login, so a refused login never burns the queue task after task.
      const refusedLine = code !== 0 ? loginRefusedLine(settings, said) : null;
      if (refusedLine) {
        notAnAttempt(job, records);
        rest(job.rests_as, new Date(now().getTime() + settings.login_refused.rest_hours * 3_600_000).toISOString(), fill(settings.words.rested_because, { said: refusedLine }));
        trouble(job.ai_id, fill(settings.words.login_refused_trouble, { login: job.rests_as, said: refusedLine }));
        if (call.tasks) {
          try { await call('/findings/keep', loginRefusedFinding(settings, { computer, login: job.rests_as, ai: job.ai_id, said: refusedLine, at: now().toISOString() })); }
          catch (error) { log({ did: 'login refusal finding waits', login: job.rests_as, error: String(error?.message ?? error) }); }
        }
        const released = await releaseHeld(call, settings, job, fill(settings.words.released_login_refused, { login: job.rests_as, said: refusedLine }));
        records.update(job.handoff_id, { login_refused: true, ...(released ? {} : { release_pending: true }) });
        log({ did: 'AI login refused', ai: job.ai_id, login: job.rests_as, handoff_id: job.handoff_id, said: refusedLine, released });
        await republish();
        return { handoff_id: job.handoff_id, code, finished: false, login_refused: true };
      }
      // An AI that reached its usage limit rests until the reset its words name (limit_reset; else limit_rest_hours from
      // now); its task is given back and planned again, and the next of the person's chosen AIs runs work meanwhile (chosenAi).
      if (code !== 0 && reachedLimit(settings, said)) {
        notAnAttempt(job, records);
        rest(job.rests_as, restUntil(settings, said, now().getTime()), fill(settings.words.rested_because, { said: limitLine() }));
        const released = await releaseHeld(call, settings, job, fill(settings.words.released_limit, { ai: job.rests_as, until: settings.resting[job.rests_as] }));
        records.update(job.handoff_id, { limit_hit: true, ...(released ? {} : { release_pending: true }) });
        log({ did: 'AI reached its usage limit', ai: job.ai_id, login: auth.login, handoff_id: job.handoff_id, released });
        await republish();
        return { handoff_id: job.handoff_id, code, finished: false, limit: true };
      }
      let read;
      try { read = (await call('/handoffs/read', { handoff_id: job.handoff_id }))?.handoff; }
      catch (error) {
        // Process exit says nothing about the persisted claim. Keep its exact take for recovery before the next
        // backlog read, even though this local process has ended; never turn an unavailable read into lost ownership.
        records.update(job.handoff_id, { final_read_pending: true, release_pending: true, recovery_because: fill(settings.words.not_finished, { code, log: logPath, computer }) });
        log({ did: 'final job read awaits recovery', handoff_id: job.handoff_id, error: String(error?.message ?? error) });
      }
      // A task run is finished by this computer from the result file the run wrote, checked against the step's submit shape
      // (finishFromAnswer). The run never finishes its own task. A refusal gives the task back with its reason.
      let refusal = null;
      if (call.tasks && !job.worker_finishes && code === 0 && read?.state === 'taken' && sameClaim(read, job)) {
        refusal = job.mode === 'turn'
          ? await finishTurn(call, settings, { job, read, out: readFileSync(replyPath, 'utf8'), outPath: replyPath, logPath, computer, at: now() })
          : await finishFromAnswer(call, settings, { job, read, logPath, at: now() });
        if (job.finish_pending) {
          records.update(job.handoff_id, { answer_pending: true, release_pending: false });
          log({ did: 'kept result awaits completion', handoff_id: job.handoff_id });
          return { handoff_id: job.handoff_id, code, finished: false, completion_pending: true };
        }
        if (refusal !== null && job.check_refused) records.update(job.handoff_id, { check_refused: job.check_refused });
        if (refusal !== null && job.cannot_do) cannotBeDone(job, records, settings);
        if (refusal === null) read = (await call('/handoffs/read', { handoff_id: job.handoff_id }))?.handoff;
      }
      const finished = read?.state === 'finished';
      if (call.tasks && job.worker_finishes && code === 0) {
        const observed = await keepProductiveContinuation(call, settings, records, records.one(job.handoff_id), log);
        job.executor_starts = observed.executor_starts;
        if (observed.progress_pending) {
          log({ did: 'original consumer continuation awaits readback', handoff_id: job.handoff_id });
          return { handoff_id: job.handoff_id, code, finished: false, completion_pending: true };
        }
      }
      let released = false;
      if (!finished && read?.state === 'taken' && read.taken_by === job.agent_id) {
        released = await releaseHeld(call, settings, job, refusal ?? fill(settings.words.not_finished, { code, log: logPath, computer }));
        if (!released) records.update(job.handoff_id, { release_pending: true });
      }
      if (call.tasks && !finished && job.executor_starts >= settings.tasks.max_attempts && read?.state === 'open' && read.continuation?.owner === job.agent_id) {
        try { await call('/handoffs/release', { handoff_id: job.handoff_id, agent_id: job.agent_id, taken_at: job.taken_at, because: settings.tasks.review_action, park: true }); }
        catch { records.update(job.handoff_id, { review_pending: true }); }
      }
      // A run that finished its task shows its AI works: an earlier failure to start or timeout leaves the card.
      if (finished && settings.trouble?.[job.ai_id]) { trouble(job.ai_id, null); await republish(); }
      // A login that finished a task works again: its refusal finding, if one is open, is marked Done.
      if (finished && call.tasks) {
        const { id } = loginRefusedFinding(settings, { computer, login: job.rests_as, ai: job.ai_id, said: '', at: '' });
        try { await call('/findings/settle', { id, at: now().toISOString() }); }
        catch (error) { log({ did: 'login refusal finding settle waits', login: job.rests_as, error: String(error?.message ?? error) }); }
      }
      log({ did: finished ? 'finished' : 'ended unfinished', handoff_id: job.handoff_id, code, summary: read?.summary ?? null });
      return { handoff_id: job.handoff_id, code, finished, ...(!finished ? { released } : {}) };
    }));
  }));
  // This pass's starts are a start mark: once the load has settled, the rise it shows is what they cost (footprintAfter).
  if (begun.length) keepFootprint(startMark(learned.kept, { measured: headroom, runs: begun.length, now: now().getTime() }));
  return { agent_id, started: begun, left: planned.left, runs };
}

// The rows here, with the AI the person chose from the helper's own settings (one place the choice is kept).
/** Whether an error is the account saying it is busy (it answered, and asked to be sent again). */
export const isBusy = error => Boolean(error?.busy);

/** Gives back a task this computer's run held, so the next AI can take it at once (`because` is what the task then says;
 * the busy account's words when none is given). → true when the account took it back. */
export async function releaseHeld(call, settings, job, because = settings.words.released_busy) {
  try {
    // A task recovery belongs to the original take, not whichever claim the latest read happens to show.
    // Missing local evidence stays pending for review; borrowing a fresh timestamp would authorize another run's release.
    if (call.tasks && (typeof job.taken_at !== 'string' || !Number.isFinite(Date.parse(job.taken_at)))) return false;
    const answer = await call('/handoffs/read', { handoff_id: job.handoff_id });
    const read = answer?.handoff;
    if (taskHasStop(read)) return true;
    if (call.tasks) {
      if (!answer || !Object.hasOwn(answer, 'handoff')) return false;
      if (read === null) return true; // An explicit absent target, rather than an unavailable read.
      if (!read || (!Object.values(settings.tasks.worker_states).includes(read.state) && !['open', 'finished'].includes(read.state))) return false;
      if (read.state === 'taken' && (typeof read.taken_by !== 'string' || typeof read.taken_at !== 'string' || !Number.isFinite(Date.parse(read.taken_at)))) return false;
    }
    if (read?.state !== 'taken' || read.taken_by !== job.agent_id || (job.taken_at && read.taken_at !== job.taken_at)) return true;
    await call('/handoffs/release', { handoff_id: job.handoff_id, agent_id: job.agent_id, generation: read.generation, because, ...(call.tasks ? { taken_at: job.taken_at } : {}), ...(call.tasks && (job.executor_starts ?? 0) >= settings.tasks.max_attempts ? { park: true } : {}) });
    return true;
  } catch { return false; }
}

// The computer's own config: absent on a computer that runs the shared settings alone (ENOENT is not an error); unreadable is.
const readOwnConfig = path => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return {}; throw error; } };

// Overlays one settings object on another: objects merge key by key, every other value (an array too) is replaced.
export function mergeSettings(base, over) {
  const out = { ...base };
  for (const [key, value] of Object.entries(over ?? {})) {
    const plain = row => row && typeof row === 'object' && !Array.isArray(row);
    out[key] = plain(value) && plain(base[key]) ? mergeSettings(base[key], value) : value;
  }
  return out;
}

export function readSettings() {
  const shared = JSON.parse(readFileSync(new URL('./take-open-work.json', import.meta.url), 'utf8'));
  // This computer's own config (take-open-work.computer.json in its state folder) overrides the shared settings where it
  // names a value: its vault, its AI logins and its account. A computer without one runs the shared settings unchanged.
  const own = readOwnConfig(join(home(shared.state_folder), 'take-open-work.computer.json'));
  // This computer's own settings (settings.json) add arguments to commands (computer_args) before anything runs.
  const settings = withComputerArgs(mergeSettings(shared, own), computerSettings());
  const kept = name => { try { return JSON.parse(readFileSync(join(home(settings.state_folder), name), 'utf8')); } catch { return {}; } };
  // resting.json holds { id: { until, because } }, or the older { id: until }.
  const rows = Object.entries(readOwnConfig(join(home(settings.state_folder), 'resting.json')));
  const resting = Object.fromEntries(rows.map(([id, row]) => [id, typeof row === 'string' ? row : row?.until]));
  const resting_because = Object.fromEntries(rows.filter(([, row]) => row?.because).map(([id, row]) => [id, row.because]));
  return { ...settings, tasks_store: computerSettings().tasks_store ?? null, local_sql_reader: sqlReader(), use_ai: chosenAiOnThisComputer(), ai_order: aiOrder(), ...restsByLogin(settings.ai_auth, resting, resting_because), trouble: kept('trouble.json') };
}

// The worker keeps scheduling/attempt receipts only. The shared task owner (tools/plan-tasks-and-todo-lists) remains the
// only queue and the only authority for claims and transitions: each tool runs over the records it names, and the writes
// it answers are kept by run-a-task-move.mjs, each conditioned on the value it was read at. This transport adapter leaves
// legacy direct callers unchanged.
// The task store's SQL is run on this computer when it names its own SQL reader (tools/run-sql-in-my-database sql-reader.mjs
// local_reader, this computer's run-sql settings): one reader process kept for the helper's life, opened once, its answers
// those of the engine's run of tool:run-sql-in-my-database. A computer that names none keeps the engine road. Why (Dec 17
// 2026): every statement of this taker went door -> engine -> SQL tool, about 10.8 s a page of open work whose statement
// ran in 0.49 s, so a pass read its 543 open tasks in 107.6 s and each start waited about 10 s for its claim write.
// The reader is the computer's setting, read into settings.local_sql_reader by readSettings, never chosen by a caller.
// One reader answers one request at a time, so a pass whose claims run at once keeps several (pooledReaders, the SQL owner's
// pool): as many as the database's free connections allow, decided once, when the first request names the store
// (readersFor), each holding up to two connections (its writing one and its reading one).
const keptSqlReaders = new Map();
const localSqlReader = (argv, pool = takerData.sql_readers) => {
  if (!Array.isArray(argv) || !argv.length) return null;
  const key = JSON.stringify(argv);
  if (!keptSqlReaders.has(key)) {
    let readers = null;
    // A pool that could not be sized (the database did not answer) is sized again at the next request.
    keptSqlReaders.set(key, async request => (await (readers ??= readersFor(argv, request.credential_name, pool).catch(error => { readers = null; throw error; })))(request));
  }
  return keptSqlReaders.get(key);
};

/** How many readers the database's free connections hold (pool), from its own count: the server's free connections less
 * pool.leave_free_connections (for every other computer and the superuser reserve), and this computer's direct-connection
 * slots (tools/run-sql-in-my-database read-data/sql-here.json most_from_this_computer) less pool.leave_free_slots, each
 * reader counted at connections_per_reader; never fewer than one. Pure. */
export function readersHeld({ server_free, this_computer_most }, pool) {
  const by = room => Math.floor(room / pool.connections_per_reader);
  return Math.max(1, Math.min(by(server_free - pool.leave_free_connections), by(this_computer_most - pool.leave_free_slots)));
}

const SQL_HERE_RULES = JSON.parse(readFileSync(new URL('../../run-sql-in-my-database/read-data/sql-here.json', import.meta.url), 'utf8'));
async function readersFor(argv, credential_name, pool) {
  const probe = keptReader(argv);
  let server_free = 0;
  try {
    const answer = await probe({ credential_name, sql: pool.free_connections_sql, read_only: true });
    server_free = Number(answer?.result?.rows?.[0]?.free ?? 0);
  } finally { await probe.close().catch(() => {}); }
  return pooledReaders(argv, readersHeld({ server_free, this_computer_most: SQL_HERE_RULES.direct_connections.most_from_this_computer }, pool));
}
/** What the helper keeps of its open-work reads, one per store and worker, for its life (taskCaller is made again each pass). */
const openRead = new Map();
/**
 * The kept open tasks of one store and worker (`key`), for the selection `selection` (what the worker may take, as JSON); a new
 * selection starts over. Each complete read adds its cursor, the newest changed_at it saw (never older than the one before);
 * since() is the cursor of the read before the last once two reads are complete, else null (read every open page).
 *   fill(records, { first })  a page of a full read (first: its first page, which starts the read over)
 *   finish()                  the full read is complete
 *   apply(changed, openStates, every) the rows changed since since() that this worker may take: an open one is kept as it is
 *                             now, any other is dropped; so is every kept one among `every` (each row changed since, of
 *                             any kind) that is not among them
 *   rows()                    the kept open tasks
 *   forget(id)                a task the store no longer holds
 * Pure apart from `map`.
 */
export function keptOpenRead(map, key, selection) {
  let kept = map.get(key);
  if (!kept || kept.selection !== selection) {
    const tasks = new Map();
    const cursors = [];
    let reading = null;
    const newest = rows => rows.reduce((at, row) => (typeof row.changed_at === 'string' && (at === null || Date.parse(row.changed_at) > Date.parse(at)) ? row.changed_at : at), null);
    const close = seen => { const last = cursors.at(-1) ?? null; const at = newest([...(seen ?? []), ...(last ? [{ changed_at: last }] : [])]); cursors.push(at ?? last); };
    kept = {
      selection,
      since: () => (cursors.length >= 2 && cursors.at(-2) !== null ? cursors.at(-2) : null),
      fill(records, { first }) { if (first || !reading) reading = new Map(); for (const row of records) reading.set(row.id, row); },
      finish() { if (!reading) return; tasks.clear(); for (const [id, row] of reading) tasks.set(id, row); close([...reading.values()]); reading = null; },
      apply(changed, openStates, every = changed) {
        const fits = new Set(changed.map(row => row.id));
        for (const row of every) if (!fits.has(row.id)) tasks.delete(row.id);
        for (const row of changed) { if (openStates.includes(row.value?.status)) tasks.set(row.id, row); else tasks.delete(row.id); }
        close([...changed, ...every]);
      },
      rows: () => [...tasks.values()],
      forget(id) { tasks.delete(id); reading?.delete(id); },
    };
    map.set(key, kept);
  }
  return kept;
}

/** (sql, params) -> rows for the task store through this computer's own SQL reader (`ask`), or null when it has none. */
const ONLY_READS = /^\s*select\b/i;
export function sqlHere(store, ask) {
  if (!ask) return null;
  return async (sql, params) => {
    // A statement that only reads says so (read_only): the reader answers it on its kept read-only connection in one round trip,
    // where a statement in a transaction costs BEGIN and COMMIT around it (650-830 ms a read against 177-228 ms for the statement
    // alone to the far server, Dec 17 2026). The server refuses a write on that connection, so a misread statement fails loudly.
    const answer = await ask({ credential_name: store.credential_name, sql, params, ...(ONLY_READS.test(sql) ? { read_only: true } : {}) });
    if (answer?.exit_code !== 0) throw new Error(`tool:run-sql-in-my-database on this computer failed: ${String(answer?.error ?? 'no answer').slice(0, 300)}`);
    if (!Array.isArray(answer.result?.rows)) throw new Error('tool:run-sql-in-my-database on this computer answered no rows.');
    return answer.result.rows;
  };
}

// The task tools this computer runs itself (run-a-task-move.mjs toolsHere), read once from their rows.
const taskToolsHere = toolsHere();

export function taskCaller(call, settings, { now = () => new Date(), computer = computerName(), localSql = localSqlReader(settings.local_sql_reader, settings.sql_readers), here = taskToolsHere } = {}) {
  const rules = settings.tasks;
  if (!rules) return call;
  if (typeof call.resource !== 'function') throw new Error('The task worker needs the addressed resource transport.');
  const workerId = `${rules.ai_kind}:${takerCard(settings, computer).agent_id}`;
  const openStates = wordsOfStates(taskRules.states.filter(state => !state.settled).map(state => state.key));
  // Where the tasks are kept: this computer's settings name the held connection of the database whose tables keep them
  // (`tasks_store`), else the account's records door keeps them. In tables, this worker's own record is a `user` row.
  const store = settings.tasks_store ? { credential_name: settings.tasks_store } : null;
  // The task tools themselves (take, change, finish) run in this process from the rows' own functions (toolsHere), as
  // move-a-stored-task runs them: through the engine each claim waited on a container run, so starts came 2.5 to 90 s apart
  // and about 3 of the 108 runs a pass planned were going at once (Dec 17 2026, 9:08 AM CST).
  const operation = tasksIn((address, method, input, key = randomUUID()) => call.resource(address, method, input, key), store,
    { runSql: store ? sqlHere(store, localSql) : null, toolsHere: here, now });
  // What a pass reads of the store (invariant 8): the ids are the one runPass plans by ('ai:') and the one the shared
  // moves are made as. An account's records door does not filter, so there the whole list is read and plan() decides.
  const matching = store ? tasksThisWorkerMayTake(settings, [`ai:${takerCard(settings, computer).agent_id}`, workerId]) : null;
  const aiKind = store ? rules.store_ai_kind : rules.ai_kind;
  const kindOf = id => String(id).split(':')[0];
  const ownerKinds = recoveryOwnerKinds(settings);
  if (ownerKinds.length && !store) throw new Error('Inactive-owner transfer requires the existing task store conditional-write transport.');
  let owners = new Map();
  let ownersLoaded = false;
  const loadOwners = async () => {
    if (ownersLoaded || !ownerKinds.length) return owners;
    const records = [];
    for (const kind of ownerKinds) {
      let after = null;
      do {
        const page = await operation('@own-records', 'records:list', { type: aiKind, where: { kind }, limit: taskRules.page_size, ...(after ? { after } : {}) });
        if (!Array.isArray(page?.records)) throw new Error('The existing owner records were not read.');
        records.push(...page.records.map(record => ({ id: record.id, type: aiKind, value: record.value })));
        if (records.length > taskRules.most_people_read) throw new Error('The configured inactive-owner kinds exceed the existing bounded owner inventory.');
        after = page.next ?? null;
      } while (after);
    }
    owners = await ownerLiveness(settings, records, now()); ownersLoaded = true;
    return owners;
  };
  const taskProgress = new Map();
  const localReceipts = startedRecords(home(settings.state_folder));
  // The records a task tool names: the task itself, its continuation owner, its assignees, and the consumer a finish checks.
  const readsOf = input => ({ ids: [
    ...(input.id ? [{ type: rules.kind, id: input.id }] : []),
    ...(input.continuation?.owner ? [{ type: kindOf(input.continuation.owner), id: input.continuation.owner }] : []),
    ...(Array.isArray(input.assignees) ? input.assignees.map(id => ({ type: kindOf(id), id })) : []),
    ...(input.check?.target ? [{ type: input.check.target.type, id: input.check.target.id }] : []),
  ] });
  // One task tool run over the records it names. `kept: false` means the account refused its write whole because the
  // task changed since it was read: nothing was written, and the caller reads again.
  const act = async (tool, input, key, guards = [], history = null) => {
    const action = tool === rules.take_tool ? 'take' : tool === rules.finish_tool ? 'finish' : input.action;
    if (input.id && ['take', 'resume', 'finish'].includes(action)) {
      const current = await operation('@own-records', 'records:read', { id: input.id, ...(store ? { with_metadata: true } : {}) });
      const value = store ? current?.value : current;
      if (taskHasStop(value)) throw Object.assign(new Error('The original task is explicitly stopped; a new assignment does not resume it.'), { refused: true });
      if (store && value && !guards.some(guard => guard.id === input.id && guard.type === rules.kind)) guards = [...guards,
        { id: input.id, type: rules.kind, value, ...(current.changed_at ? { changed_at: current.changed_at } : {}) }];
    }
    const receipt = tool === rules.take_tool && key && input.id ? localReceipts.one(input.id) : null;
    const pending = receipt?.claim_pending && receipt.request_key === key && receipt.agent_id === input.as;
    return runTaskMove(operation, { tool, input, key, read: readsOf(input), reads: rules.task_reads, waitSeconds: rules.task_wait_seconds, guards, history,
      ...(pending ? { prepared: receipt.claim_request ?? null, onPrepared: request => {
        const current = localReceipts.one(input.id);
        if (!current?.claim_pending || current.request_key !== key || current.agent_id !== input.as)
          throw new Error('The original pending claim changed before its request could be kept.');
        localReceipts.update(input.id, { claim_request: request });
      } } : {}) });
  };
  const workerStateOfTask = task => workerStateOf(task?.status, settings);
  const shown = task => task ? { ...task, handoff_id: task.id, task: true, assignees: task.assignees ?? [],
    state: workerStateOfTask(task) === 'done' && task.check?.consumer?.identity && task.check.acceptance_identity && task.check.taken_at === task.taken_at ? 'finished' : workerStateOfTask(task),
    from_agent: task.sent_by, handed_at: task.sent_at, priority: priorityNumber(task.priority),
    // The shared take action decides whether an old claim can be taken. An adapter never owns that stale-time rule.
    hold_until: workerStateOfTask(task) === 'taken' ? now().toISOString() : null,
    next_step: Date.parse(task.continuation?.after) > now().getTime() ? { kind: 'dependency' } : null,
    input: task.input ?? {},
    ...(ownerKinds.length ? { recovery: recoveryFor(settings, task, owners, workerId, taskProgress.get(task.id), now()) } : {}),
    ...(store ? { continuing: continuationFor(settings, task, localReceipts.one(task.id), workerId) } : {}),
  } : null;
  const resumeDue = async task => {
    if (taskHasStop(task)) return task;
    const record = localReceipts.one(task?.id);
    if (record && !record.ended_at || record?.progress_pending
      || record?.worker_finishes && record.code === 0 && !record.progress_reviewed) return task;
    if ((record?.executor_starts ?? 0) >= rules.max_attempts && JSON.stringify(record.job_contract) === JSON.stringify(taskContract(shown(task), settings))) return task;
    if (workerStateOfTask(task) !== 'blocked' || task.continuation?.owner !== workerId || Date.parse(task.continuation.after) > now().getTime()) return task;
    const resumed = await act(rules.move_tool, { as: workerId, id: task.id, action: 'resume', because: rules.recovery_action });
    if (!resumed.kept) throw new Error('The task changed before its resume was written; the next pass reads it again.');
    if (typeof resumed.result?.moved !== 'boolean') throw new Error('The shared resume returned no transition result.');
    return resumed.result.task;
  };
  const adapted = async (path, body = {}) => {
    if (path === '/handoffs/consumer-progress' || path === '/handoffs/keep-progress') {
      if (!store || body.agent_id !== workerId) return { progress: null };
      const current = await operation('@own-records', 'records:read', { id: body.handoff_id, with_metadata: true });
      if (!current?.value || taskHasStop(current.value) || !sameClaim(current.value, body)) return { progress: null };
      const task = current.value;
      const keeping = path === '/handoffs/keep-progress';
      const receipt = localReceipts.one(body.handoff_id);
      if (keeping && (workerStateOfTask(task) !== 'blocked' || task.continuation?.owner !== workerId
        || !String(task.last_move?.key ?? '').endsWith(`:wait:${body.handoff_id}`)
        || !receipt?.worker_finishes || receipt.code !== 0 || !sameClaim(task, receipt))) return { progress: null };
      if (!keeping && workerStateOfTask(task) !== 'taken') return { progress: null };
      const baseline = receipt?.consumer_baseline;
      if (keeping && !baseline) return { progress: null };
      const target = task.acceptance?.target;
      if (!target?.id || !target.type) return { progress: null };
      const consumer = await operation('@own-records', 'records:read', { id: target.id, with_metadata: true });
      if (!consumer?.value) return { progress: null };
      let observed;
      try { observed = consumerProgress(task, consumer.value); } catch { return { progress: null }; }
      if (!keeping) return { progress: observed };
      if (observed.acceptance_identity !== baseline.acceptance_identity) return { progress: null };
      const prior = task.continuation_progress?.acceptance_identity === observed.acceptance_identity ? task.continuation_progress : null;
      const replay = prior?.observations?.find(one => one.taken_at === body.taken_at && one.request_key === receipt.request_key);
      if (replay) return { progress: replay };
      const earned = new Set([...(baseline.met ?? []), ...(prior?.achieved ?? [])]);
      const met = observed.met.filter(id => !earned.has(id));
      if (!met.length || observed.consumer.identity === baseline.consumer?.identity) return { progress: null };
      const progress = { by: workerId, taken_at: body.taken_at, request_key: receipt.request_key,
        checked_at: now().toISOString(), consumer: observed.consumer, met, before: baseline.consumer };
      const checkpoint = { acceptance_identity: observed.acceptance_identity, achieved: [...new Set([...earned, ...met])],
        observations: [...(prior?.observations ?? []), progress] };
      await operation('@own-records', 'records:write', { records: [{ id: body.handoff_id, type: rules.kind,
        value: { ...task, continuation_progress: checkpoint }, expected: { type: rules.kind, value: task } }],
        guards: [{ id: body.handoff_id, type: rules.kind, value: task, changed_at: current.changed_at },
          { id: target.id, type: target.type, value: consumer.value, ...(consumer.changed_at ? { changed_at: consumer.changed_at } : {}) }] });
      return { progress };
    }
    if (path === '/handoffs/open-page') {
      const cursor = body.after ? JSON.parse(body.after) : { state: 0, after: null };
      if (!Number.isInteger(cursor.state) || cursor.state < 0 || cursor.state >= openStates.length) throw new Error('The open-task cursor names no declared state.');
      await loadOwners();
      const inactive = [...owners.values()].filter(owner => owner.known && !owner.live).map(owner => owner.id);
      const takeoverStates = wordsOfStates(taskRules.transitions.filter(edge => edge.action === 'take').map(edge => edge.from));
      const selected = matching && [...matching, ...inactive.flatMap(id => [
        { status: { in: takeoverStates }, taken_by: { in: [id] } },
        { status: { in: takeoverStates }, assignees: { contains: [id] } },
      ])];
      // In tables, what a pass read is kept for the helper's life (openRead) and a later pass reads only the rows changed since
      // the cursor of the read before the last, so a write still committing during one read is seen by the next; a changed row
      // that left the open states is dropped. The first two reads, and every read after what this worker may take changed
      // (an owner went inactive), read every open page. Why (Dec 17 2026): every pass read all 543 open tasks again though
      // about 7 rows a minute change (CLAUDE.md rule 21: decide once when something changes, never on every read).
      const kept = store ? keptOpenRead(openRead, `${home(settings.state_folder)}\n${store.credential_name}\n${workerId}`, JSON.stringify(selected ?? null)) : null;
      if (kept && !body.after && kept.since() !== null) {
        // Every row changed since (its id and status only), and those of them this worker may take (whole): a kept task that
        // changed and no longer fits (handed on to someone else) is dropped, never left as this worker's.
        const changedSince = async only => {
          const rows = [];
          let after = null;
          do {
            const page = await operation('@own-records', 'records:list', { type: rules.kind, limit: 100, changed_after: kept.since(), ...only, ...(after ? { after } : {}) });
            if (!Array.isArray(page?.records)) throw new Error('The account did not return its task records.');
            rows.push(...page.records);
            after = page.next ?? null;
          } while (after);
          return rows;
        };
        const every = await changedSince({ fields: ['status'] });
        const fitting = selected ? await changedSince({ matching: selected }) : every;
        kept.apply(fitting, openStates, every);
        const work = [];
        for (const row of kept.rows()) {
          taskProgress.set(row.id, row.changed_at);
          work.push(shown(await resumeDue({ id: row.id, ...row.value })));
        }
        return { work: work.filter(Boolean), agents: [], next_after: null };
      }
      const page = await operation('@own-records', 'records:list', { type: rules.kind, where: { status: openStates[cursor.state] }, limit: 100, ...(selected ? { matching: selected } : {}), ...(cursor.after ? { after: cursor.after } : {}) });
      if (!Array.isArray(page?.records)) throw new Error('The account did not return its task records.');
      kept?.fill(page.records, { first: cursor.state === 0 && !cursor.after });
      const work = [];
      for (const row of page.records) {
        taskProgress.set(row.id, row.changed_at);
        work.push(shown(await resumeDue({ id: row.id, ...row.value })));
      }
      const next = page.next ? { state: cursor.state, after: page.next }
        : cursor.state + 1 < openStates.length ? { state: cursor.state + 1, after: null } : null;
      if (!next) kept?.finish();
      return { work: work.filter(Boolean), agents: [], next_after: next ? JSON.stringify(next) : null };
    }
    if (path === '/handoffs/read') {
      const found = await operation('@own-records', 'records:read', { id: body.handoff_id, ...(ownerKinds.length ? { with_metadata: true } : {}) });
      if (found === undefined || ownerKinds.length && found !== null && !Object.hasOwn(found, 'value')) throw new Error('The account did not return the task read.');
      const value = ownerKinds.length ? found === null ? null : found.value : found;
      if (ownerKinds.length && found) taskProgress.set(body.handoff_id, found.changed_at);
      if (value === undefined) throw new Error('The account did not return the task read.');
      // Exact local receipt recovery remains independent of a backlog/owner listing failure.
      if (ownerKinds.length && value && value.taken_by !== workerId && !(value.assignees ?? []).includes(workerId)) await loadOwners();
      return { handoff: value === null ? null : shown(await resumeDue({ id: body.handoff_id, ...value })) };
    }
    if (path === '/handoffs/take') {
      try {
        let guards = [];
        const receipt = localReceipts.one(body.handoff_id);
        const pending = receipt?.claim_pending && receipt.request_key === body.request_key && receipt.agent_id === body.agent_id;
        if (pending && (receipt.claim_request || receipt.ended_at)) {
          const current = await operation('@own-records', 'records:read', { id: body.handoff_id });
          if (!current || typeof current.status !== 'string') throw new Error('The original pending claim task was not read.');
          const expected = `${body.request_key}:take:${body.handoff_id}`;
          if (current.take_request?.key === expected && current.taken_by === body.agent_id
            && workerStateOfTask(current) === 'taken' && typeof current.taken_at === 'string'
            && Number.isFinite(Date.parse(current.taken_at)) && current.take_request.taken_at === current.taken_at)
            return { handoff: shown({ id: body.handoff_id, ...current }), note: 'The exact original take is already kept.' };
          // A recorded REQUEST-size rejection is definitive, including on older receipts without the request: the
          // engine refused that operation before running it. It cannot become a late write. Do not generalize this
          // to a timeout, unreadable task, or key collision: those leave the original outcome uncertain.
          if (Number.isFinite(Date.parse(receipt.ended_at)) && typeof receipt.refused === 'string'
            && /^Trillion refused this call before it ran, so nothing happened: This request is larger than the engine door takes:/.test(receipt.refused))
            return { handoff: null, note: 'The original request was refused before execution; its retained receipt is settled.' };
        }
        if ((body.recovery || body.continuing) && body.agent_id !== workerId) return { handoff: null, note: 'A successor must take as this actual existing worker.' };
        if (!(pending && receipt.claim_request) && (body.recovery || body.continuing)) {
          if (!store || body.recovery && !ownerKinds.length) return { handoff: null, note: 'This computer has no inactive-owner responsibility route.' };
          const current = await operation('@own-records', 'records:read', { id: body.handoff_id, with_metadata: true });
          if (!current?.value) return { handoff: null, note: 'The original task is absent or unreadable.' };
          const task = { id: body.handoff_id, ...current.value };
          const replay = task.take_request;
          const sameRequest = replay?.key === `${body.request_key}:take:${body.handoff_id}`
            && replay.taken_at === task.taken_at && task.taken_by === body.agent_id && workerStateOfTask(task) === 'taken';
          if (!sameRequest && body.continuing) {
            const receipt = localReceipts.one(body.handoff_id);
            const allowed = continuationFor(settings, task, receipt, workerId);
            // Executor mode is a local planning hint, not delegation authority. An upgraded full-original runner
            // may add worker_finishes between listing and claim; only the exact prior take and actor are authority.
            if (!allowed || ['request_key', 'taken_at', 'acting_for'].some(field => allowed[field] !== body.continuing[field])
              || allowed.acting_for !== (body.acting_for ?? null)) return { handoff: null, note: 'The original owned continuation or delegation changed before take.' };
            guards = [{ id: body.handoff_id, type: rules.kind, value: current.value, changed_at: current.changed_at }];
          } else if (!sameRequest) {
            const ids = workerStateOfTask(task) === 'taken' ? [task.taken_by] : task.assignees ?? [];
            const currentOwners = [];
            for (const id of ids) {
              if (typeof id !== 'string') continue;
              const value = await operation('@own-records', 'records:read', { id });
              if (value) currentOwners.push({ id, type: aiKind, value });
            }
            const currentLiveness = await ownerLiveness(settings, currentOwners, now());
            const allowed = recoveryFor(settings, task, currentLiveness, workerId, current.changed_at, now());
            if (!allowed || allowed.owner !== body.recovery.owner || allowed.acting_for !== (body.acting_for ?? null)
              || allowed.previous_taken_by !== body.recovery.previous_taken_by || allowed.previous_taken_at !== body.recovery.previous_taken_at
              || String(allowed.changed_at) !== String(body.recovery.changed_at)) return { handoff: null, note: 'The original owner, task progress or authority changed before transfer.' };
            if (liveActorChats(settings, new Set([allowed.owner]), now().getTime()).has(allowed.owner)) return { handoff: null, note: 'The original native session is still making progress.' };
            const owner = currentOwners.find(record => record.id === allowed.owner);
            guards = [owner, { id: body.handoff_id, type: rules.kind, value: current.value, changed_at: current.changed_at }];
          }
        }
        const history = guards.length && body.recovery ? { kind: 'take', by: workerId, canonical_tool: rules.take_tool,
          request_key: body.request_key, reason: 'The recorded responsible AI expired; preserve its exact original work and claim during qualified responsibility transfer.', recovery: body.recovery } : null;
        const { result, kept } = await act(rules.take_tool, { as: body.agent_id, id: body.handoff_id, ...(body.acting_for ? { acting_for: body.acting_for } : {}) }, body.request_key, guards, history);
        if (!Object.hasOwn(result, 'taken')) throw new Error('The shared take returned no claim result.');
        // Refused whole by the account's conditional write: nothing was taken, so the next pass reads the task again.
        if (!kept) {
          // A lost database reply may hide this exact original take. Its retained request identity, signature and
          // timestamp distinguish an already-applied write from a different worker or a newer same-worker claim.
          const current = await operation('@own-records', 'records:read', { id: body.handoff_id });
          const expected = result.taken?.take_request;
          if (expected && current?.take_request?.key === expected.key && current.take_request.signature === expected.signature
            && current.take_request.taken_at === current.taken_at && current.taken_at === result.taken.taken_at
            && current.taken_by === body.agent_id && workerStateOfTask(current) === 'taken') return { handoff: shown({ id: body.handoff_id, ...current }), note: 'The original take was already kept.' };
          return { handoff: null, note: 'The task or its owner changed before it could be taken.' };
        }
        return { handoff: shown(result.taken), note: result.reason };
      } catch (error) {
        // A declared rule refusal cannot have claimed the task. Transport loss and pending tasks remain uncertain.
        if (/The rule for .take.|cannot be given .take.|No task .* is among the records/.test(error?.message ?? '')) error.refused = true;
        // A task removed from the store leaves no changed row behind: its refused take is how the kept read learns it is gone.
        if (/No task .* is among the records/.test(error?.message ?? '')) for (const read of openRead.values()) read.forget(body.handoff_id);
        throw error;
      }
    }
    if (path === '/handoffs/answer') {
      const before = await operation('@own-records', 'records:read', { id: body.handoff_id });
      if (!before) throw new Error('The task was not found to record its answer.');
      if (taskHasStop(before)) throw Object.assign(new Error('The original task is explicitly stopped.'), { refused: true });
      // The final read may already be stale. Check the same original claim at this mutation's own read, then let
      // the conditional write refuse any replacement after it; no older run writes a newer claim's answer.
      if (workerStateOfTask(before) !== 'taken' || !sameClaim(before, body)) throw new Error('The task is not held by this exact run; its answer was not written.');
      await operation('@own-records', 'records:write', { records: [{ id: body.handoff_id, type: rules.kind, value: { ...before, answer: body.answer }, expected: { type: rules.kind, value: before } }] });
      return { recorded: true };
    }
    if (path === '/handoffs/plan') {
      const { result, kept } = await act(rules.move_tool, { as: body.agent_id, id: body.handoff_id, action: 'plan', taken_at: body.taken_at, acceptance: body.acceptance }, randomUUID());
      if (!kept) throw new Error('The task changed before its acceptance was saved; the next pass reads it again.');
      if (typeof result?.moved !== 'boolean') throw new Error('The shared plan returned no transition result.');
      if (!result.moved) throw Object.assign(new Error('The shared plan refused this acceptance.'), { refused: true });
      return { moved: true };
    }
    if (path === '/handoffs/finish') {
      const { result, kept } = await act(rules.finish_tool, { as: body.agent_id, id: body.handoff_id, taken_at: body.taken_at, result: body.result, check: body.check }, randomUUID());
      if (!kept) throw new Error('The task changed before its finish was written; the next pass reads it again.');
      if (typeof result?.moved !== 'boolean') throw new Error('The shared finish returned no transition result.');
      if (!result.moved) throw Object.assign(new Error('The shared finish refused this result against its saved consumer acceptance.'), { refused: true });
      return { result };
    }
    // A finding on the board is a task record of the store (its id the finding's own): kept once and counted again by each
    // repeat (reopened when it was closed), and marked Done when what it found is over. Each write is conditioned on the
    // record as read, like every task move.
    if (path === '/findings/keep' || path === '/findings/settle') {
      const before = await operation('@own-records', 'records:read', { id: body.id });
      const closed = value => ['Done', 'Not needed'].includes(value?.status);
      let value;
      if (path === '/findings/settle') {
        if (!before || closed(before)) return { kept: false };
        value = { ...before, status: 'Done', ok_again_at: body.at, changed_at: body.at };
      } else {
        const at = body.details.at;
        value = before
          ? { ...before, status: closed(before) ? 'To do' : before.status, ...body.details, first_at: before.first_at ?? at, last_at: at, times: (before.times ?? 1) + 1, changed_at: at }
          : { title: body.title, description: body.description, status: 'To do', labels: body.labels, ...body.details, first_at: at, last_at: at, times: 1,
            made_at: at, changed_at: at, created_at: at.slice(0, 10) };
      }
      await operation('@own-records', 'records:write', { records: [{ id: body.id, type: rules.kind, value, expected: before ? { type: rules.kind, value: before } : null }] });
      return { kept: true };
    }
    if (path === '/handoffs/resume') {
      const { result, kept } = await act(rules.move_tool, { as: body.agent_id, id: body.handoff_id, action: 'resume', because: body.because }, randomUUID());
      if (!kept) throw new Error('The task changed before its resume was written; the next pass reads it again.');
      if (typeof result?.moved !== 'boolean') throw new Error('The shared resume returned no transition result.');
      return { moved: result.moved };
    }
    if (path === '/handoffs/release') {
      const { result, kept } = await act(rules.move_tool, { as: body.agent_id, id: body.handoff_id, action: body.park ? 'wait' : 'release', taken_at: body.taken_at, because: body.because,
        continuation: { owner: body.agent_id, action: body.park ? rules.review_action : rules.recovery_action, after: new Date(now().getTime() + (rules.recovery_after_seconds ?? 60) * 1000).toISOString(), reason: body.because } }, body.request_key);
      if (!kept) throw new Error('The task changed before this release was written; the next pass reads it again.');
      if (typeof result?.moved !== 'boolean') throw new Error('The shared recovery returned no transition result.');
      const job = shown(result.task);
      if (body.park && result.moved) startedRecords(home(settings.state_folder)).update(body.handoff_id, { parked: true, parked_move: job.last_move?.key });
      // A lost CAS is not a released claim. Readback decides whether this worker still holds it.
      if (!result.moved && job.state === 'taken' && job.taken_by === body.agent_id) throw new Error('The task changed before release.');
      return { moved: result.moved, job };
    }
    // The helper's identity is its canonical AI record. Preserve unrelated cells and existing person choices.
    if (path === '/agents/publish') {
      const id = body.agent_id;
      const before = await operation('@own-records', 'records:read', { id });
      if (before === undefined) throw new Error('The account did not return the worker AI record.');
      try { await operation('@own-records', 'records:write', { records: [{ id, type: aiKind, value: { ...(before ?? {}), ...(store ? { name: before?.name ?? body.name } : {}), kind: before?.kind ?? rules.default_ai_kind,
        label: before?.label ?? body.name, agent_id: before?.agent_id ?? id.slice(id.indexOf(':') + 1), can: before?.can ?? ['any'], live: { ...(before?.live ?? {}), seen_at: now().toISOString(), minutes: 60 },
        runs_on: before?.runs_on ?? { device: body.where, place: 'placement:your-computer' }, capacity: body.capacity }, expected: before === null ? null : { type: aiKind, value: before } }] }); }
      catch (error) {
        if (error?.code !== 'original_command_conflict' && !String(error?.message).includes('original_command_conflict')) throw error;
        // Another pass published the same AI card first. Its fresh cells win; claiming still uses the task's conditional write.
      }
      return { agent_id: id };
    }
    throw new Error(`The task worker does not use legacy operation ${path}.`);
  };
  adapted.tasks = true;
  adapted.resource = call.resource;
  return adapted;
}

/** The account's /mcp/api routes with the personal key; an answer saying to send again (retry-after) is sent again. */
// A busy answer is sent again after each of backoff_seconds in turn (never sooner than the account's own retry-after),
// then given up with an error marked busy.
export function accountCaller(origin, key, { backoff_seconds = readSettings().busy.backoff_seconds, wait = seconds => new Promise(resolve => setTimeout(resolve, seconds * 1000)), send = fetch } = {}) {
  const call = async (path, body) => {
    for (let attempt = 0; ; attempt += 1) {
      const answer = await send(`${origin.replace(/\/$/, '')}/mcp/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
      const value = await answer.json().catch(() => ({}));
      if (answer.ok) return value;
      const said = answer.headers.get('retry-after');
      const after = said === null ? NaN : Number(said);
      if (!Number.isFinite(after)) throw new Error(`${path}: ${value.error ?? answer.status}`);
      if (attempt >= backoff_seconds.length) throw Object.assign(new Error(`${path}: ${value.error ?? answer.status}`), { busy: true });
      await wait(Math.max(after, backoff_seconds[attempt]));
    }
  };
  // The same direct /mcp route the keychain bridge carries, with keys confined to the Authorization header.
  call.resource = async (address, method, input, request_key = randomUUID()) => {
    const message = { jsonrpc: '2.0', id: request_key, method: 'tools/call', params: { name: 'do_one_thing_in_my_account', arguments: { address, method, input, request_key } } };
    for (let attempt = 0; ; attempt += 1) {
      const response = await send(`${origin.replace(/\/$/, '')}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${key}` }, body: JSON.stringify(message) });
      const reply = await response.json().catch(() => null);
      if (!response.ok || reply?.error) {
        const after = Number(response.headers.get('retry-after') ?? NaN);
        if (Number.isFinite(after) && attempt < backoff_seconds.length) { await wait(Math.max(after, backoff_seconds[attempt])); continue; }
        throw Object.assign(new Error(reply?.error?.message ?? `The addressed resource call failed (${response.status}).`), { busy: Number.isFinite(after) });
      }
      const result = reply?.result;
      if (result?.isError) throw new Error(result.content?.find(row => row.type === 'text')?.text ?? 'The addressed resource operation was refused.');
      if (result?.structuredContent !== undefined) return result.structuredContent;
      const text = result?.content?.find(row => row.type === 'text')?.text;
      if (text !== undefined) { try { return JSON.parse(text); } catch { throw new Error('The addressed resource operation returned unreadable output.'); } }
      if (result === undefined) throw new Error('The addressed resource operation returned no result.');
      return result;
    }
  };
  // One file's first bytes by its name or identity (GET /namespace/contents), as { encoding, content }: what a task
  // points at, read by the sorting step (triage-open-work.mjs attachedText).
  call.readFile = async (name, length = 65536) => {
    const answer = await send(`${origin.replace(/\/$/, '')}/mcp/api/namespace/contents/read`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ name, offset: 0, length }) });
    if (!answer.ok) return null;
    return answer.json().catch(() => null);
  };
  return call;
}

/** This computer's name, which its taker's agent id is made from (takerCard): the `computer_name` this computer's settings
 * keep when they name one, else the name macOS shows (scutil), else the host name. A taker the engine keeps runs in a
 * sandbox that can start neither scutil nor ask its service, so its row's settings name the computer, and the taker keeps
 * the same agent id, and the same users row, it had when it ran by hand. */
export function computerName() {
  const named = computerSettings().computer_name;
  if (typeof named === 'string' && named.trim()) return named.trim();
  try { return execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8' }).trim() || hostname(); } catch { return hostname(); }
}

/** The same work-taking identity is advertised by the live helper and used when a pass claims work. It also says which of
 * the chosen AIs rest (until when and why, capacity.resting), what went wrong with one that did not rest (capacity.trouble),
 * and when every chosen AI rests (capacity.all_resting), in the description too, so the person sees it in Trillion. */
export function takerCard(settings, computer = computerName(), now = new Date().toISOString(), runnable = () => true) {
  // The AI named is the one that runs now (chosenAi with the programs found); with none found, the first chosen one.
  const ai = chosenAi(settings, now, runnable) ?? settings.ais.find(item => item.id === orderOf(settings)[0]);
  const label = id => settings.ais.find(item => item.id === id)?.label ?? id;
  const order = orderOf(settings);
  const resting = order.map(id => [id, restOf(settings, id, now)]).filter(([, rest]) => rest)
    .map(([id, rest]) => ({ ai: id, until: rest.until, because: rest.because ?? fill(settings.words.rested_because, { said: 'no reason kept' }), ...(rest.login ? { login: rest.login } : {}) }));
  const troubled = order.filter(id => settings.trouble?.[id]).map(id => ({ ai: id, at: settings.trouble[id].at, what: settings.trouble[id].what }));
  const all_resting = order.length > 0 && resting.length === order.length;
  const lines = [
    ...(all_resting ? [fill(settings.words.all_resting, { resting: resting.map(row => fill(settings.words.resting_line, { ai: label(row.ai), until: row.until, because: row.because })).join(' ') })]
      : resting.map(row => fill(settings.words.resting_line, { ai: label(row.ai), until: row.until, because: row.because }))),
    ...troubled.map(row => fill(settings.words.trouble_line, { ai: label(row.ai), what: row.what })),
  ];
  return {
    agent_id: `${settings.agent_id_prefix}${computer.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`,
    name: fill(settings.agent_name, { ai: ai.label, computer }),
    description: [fill(settings.agent_description, { ai: ai.label, computer }), ...lines].join(' '),
    harness: ai.label, where: computer, takes_work: true,
    capacity: { headroom: settings.headroom, ttl_minutes: 60, ...(resting.length ? { resting, all_resting } : {}), ...(troubled.length ? { trouble: troubled } : {}) },
    delivery: { stream: true },
  };
}

// One page of open work, read again after each of backoff_seconds in turn when the read fails (a dropped connection
// partway through a walk of ~90 pages), then given up with the last error. A busy answer was already sent again by
// accountCaller, so it is not waited on twice.
export async function readPage(call, body, { backoff_seconds = readSettings().page_retry.backoff_seconds, wait = seconds => new Promise(resolve => setTimeout(resolve, seconds * 1000)) } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try { return await call('/handoffs/open-page', body); } catch (error) {
      if (error?.busy || attempt >= backoff_seconds.length) throw error;
      await wait(backoff_seconds[attempt]);
    }
  }
}

/** Every piece of open work the account holds, a page at a time: { work, agents }. */
export async function listOpenWork(call, retry) {
  const work = [];
  const cards = new Map();
  let after = null;
  do {
    const page = await readPage(call, { after, limit: 50, agent_scope: 'work' }, retry);
    if (!Array.isArray(page?.work) || !Array.isArray(page.agents)) throw new Error('The account did not return its open work.');
    work.push(...page.work);
    for (const card of page.agents) cards.set(card.agent_id, card);
    after = page.next_after ?? null;
  } while (after);
  return { work, agents: [...cards.values()] };
}

/** The helper's handler's pass (wake-handlers/take-open-work.mjs): one full pass that reads the open work once for
 * sorting and taking and returns once the runs are started; it answers `idle` when it sorted nothing and started nothing.
 * afterRuns (optional) is called once every run this pass started has ended, so a freed slot is filled at once. */
export default async function takeOpenWork({ afterRuns = null } = {}) {
  const settings = readSettings();
  const log = entry => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), part: 'take-open-work', ...entry })}\n`);
  const call = taskCaller(operationCaller(accountOfSettings(settings), { env: childEnv() }), settings);
  return takeOpenWorkPass({ settings, call, computer: computerName(), log, afterRuns });
}

/** The helper's full pass, with its account and computer supplied. Recovery uses exact task reads before a
 * failed backlog page or triage can prevent old claims from returning to their existing owner. */
export async function takeOpenWorkPass({ settings, call, computer, log = () => {}, afterRuns = null, now = () => new Date() }) {
  await recoverOwnedRuns({ settings, call, log, now });
  // New work is sorted before execution, after the receipts of earlier work have been reconciled.
  let listed = await listOpenWork(call, { backoff_seconds: settings.page_retry?.backoff_seconds });
  let sorted = null;
  if (settings.triage && !call.tasks) {
    const triage = await import('./triage-open-work.mjs');
    sorted = await triage.runTriage({ settings, call, computer, log, listed });
    const closed = new Set(sorted?.closed ?? []);
    if (closed.size) listed = { ...listed, work: listed.work.filter(item => !closed.has(item.handoff_id)) };
  }
  const { runs, ...rest } = await runPass({ settings, call, computer, log, now, alreadyPublished: !call.tasks, listed });
  if (afterRuns && runs.length) Promise.allSettled(runs).then(() => afterRuns());
  return { ...rest, idle: !rest.started.length && !(sorted?.verdicts?.length) };
}

async function main(argv) {
  const settings = readSettings();
  const pairs = Object.fromEntries(argv.flatMap((value, index) => (value.startsWith('--') ? [[value.slice(2), argv[index + 1]?.startsWith('--') ? 'true' : argv[index + 1] ?? 'true']] : [])));
  if (!pairs.once) throw new Error('Run one pass with --once.');
  const log = entry => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  const call = taskCaller(operationCaller(accountOfSettings(settings), { env: childEnv() }), settings);
  await recoverOwnedRuns({ settings, call, log });
  if (settings.triage && !call.tasks && !pairs['handoff-id']) { const triage = await import('./triage-open-work.mjs'); await triage.runTriage({ settings, call, computer: computerName(), log }); }
  const pass = await runPass({ settings, call, computer: computerName(), log, onlyHandoffId: pairs['handoff-id'] ?? null });
  const ended = await Promise.all(pass.runs);
  log({ did: 'pass done', agent_id: pass.agent_id, started: pass.started, ended, left: pass.left });
}

const isEntryScript = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
if (isEntryScript()) {
  main(process.argv.slice(2)).catch(error => { process.stderr.write(`${error.stack ?? error}\n`); process.exit(1); });
}

