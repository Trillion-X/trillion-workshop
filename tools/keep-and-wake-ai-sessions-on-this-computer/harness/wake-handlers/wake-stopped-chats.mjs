// harness/wake-handlers/wake-stopped-chats.mjs
//
// Purpose
//   Find the AI chats on this computer that stopped before their turn finished (a usage limit, an error from the AI
//   service, a cut-off turn, a background chat stuck on a prompt nobody can answer) and the chats that are gone while
//   open board rows still name them as their worker, and say which chats an earlier finding named have answered
//   again. It is tool:find-stopped-ai-chats-on-this-computer (what-this-tool-does-and-how-to-run-it.json): a computer
//   run the engine starts on a due-time wake of workflow:notice-stopped-ai-chats-on-this-computer, which keeps one
//   calendar_tasks row per stopped chat and tells the router each new stop. This file only reads; it keeps nothing
//   and tells nobody.
//     node harness/wake-handlers/wake-stopped-chats.mjs < input.json
//   input: { home, open?: [{ source_id, stopped_at, transcript, kind }], board_rows?: [{ id, session }] }
//   answer (one JSON line): { checked_at, stopped: [session], settled: [{ source_id, why, at }] }
//
// Non-negotiable invariants
//   1. It reads only the places its rules name under `home` (the person's home folder, given in the input), which the
//      run's read-a-folder grants allow; it writes nothing and starts nothing.
//   2. One entry per chat (its `source_id`, the chat's own session id with its AI's prefix): a stopped chat, its stopped
//      lanes (helper AIs inside it) and the open board rows that name it are one entry.
//   3. A busy live session is never a stop. A live session waiting on a prompt nobody can answer is a stuck stop once
//      it has waited after_minutes. A live session that is idle, and a session whose process is gone, are judged by the
//      last turn row of their transcript: idle after an error is still a stop nobody will notice.
//   4. Quiet is measured from each transcript's last turn row, not its mtime: queued messages sent to a stuck chat
//      append rows to its file and would restart the clock on every message.
//   5. A chat named by an open board row (by the first characters of its session id) is reported when it has no live
//      session and its transcript has been quiet quiet_minutes, however long ago it went quiet: that is how a lane
//      that died a day ago is still found. A board row whose chat is not on this computer is left alone.
//   6. A chat an earlier finding named (`open`) is settled only by evidence: it is working again, its transcript has
//      a finished turn newer than the stop (a turn still running settles nothing), or (for a chat found only through its board rows) no open board row names it
//      any more, or it was judged this check (active in the look-back window) and neither it nor any of its lanes is
//      stopped (a chat whose only stops were lanes settles when they go on). A chat that only fell out of the look-back
//      window is still stopped.
//   7. Nothing here names an AI, a stop reason, a place or a word shown to anyone: every one is a row in
//      harness/wake-stopped-chats.json; adding an AI is a `chats` row.
//
import { closeSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initSync, testsHold } from '../../../formula-engine/built-stored-bytes/formula-engine/formula_engine.js';

const RULES_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'wake-stopped-chats.json');
export const readRules = () => JSON.parse(readFileSync(RULES_FILE, 'utf8'));

const at = (row, path) => path.reduce((value, key) => (value == null ? undefined : value[key]), row);

// The formula engine decides every test, from the bytes the Workshop ships.
initSync({ module: readFileSync(new URL(import.meta.resolve('../../../formula-engine/built-stored-bytes/formula-engine/formula_engine_bg.wasm'))) });

/** One test of the rules' shape: { path, equals | one_of | present | starts_with }, decided by the formula engine. */
export function holds(row, test) {
  return testsHold({ tests: [test], row });
}

const fill = (template, values) => template.replace(/\{(\w+)\}/g, (whole, name) => (name in values ? String(values[name]) : whole));

/** Parsed rows from text that may start mid-line (a tail): unreadable lines are left out. */
export function rowsOf(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* the first line of a tail is cut; a torn last line is still being written */ }
  }
  return rows;
}

/**
 * What a chat's transcript says about its last turn, from its rows in order.
 * → null (no turn row: nothing to judge) | { finished: true, row, intentional_stop? } | { stopped: reason, row, resumes_at_ms | null, idle_too, active_ms? }
 * active_ms: with the chat's `activity_row`, the newest time of a row after the last turn row that the test holds (a
 * turn still writing rows is not quiet, however long ago it started).
 */
export function judge(rows, chat) {
  const last = rows.findLast(row => holds(row, chat.turn_row));
  if (!last) return null;
  const rule = chat.rows.find(item => item.when.every(test => holds(last, test)));
  if (!rule || rule.finished) return { finished: true, row: last, ...(rule?.intentional_stop ? { intentional_stop: true } : {}) };
  const stoppedMs = Date.parse(last.timestamp ?? '') || null;
  const activeMs = chat.activity_row ? activeAfter(rows, last, chat.activity_row) : null;
  let resumesMs = null;
  if (rule.resumes_at) {
    const value = Number(at(last, rule.resumes_at.path));
    if (Number.isFinite(value) && value > 0) resumesMs = rule.resumes_at.unit === 'seconds' ? value * 1000 : value;
  } else if (rule.wait_minutes && stoppedMs) resumesMs = stoppedMs + rule.wait_minutes * 60_000;
  return { stopped: rule.stopped, row: last, resumes_at_ms: resumesMs, idle_too: rule.idle_too === true, ...(activeMs ? { active_ms: activeMs } : {}) };
}

/** The newest time of a row after `last` that holds `test`, or null. */
function activeAfter(rows, last, test) {
  let newest = null;
  for (let index = rows.lastIndexOf(last) + 1; index < rows.length; index += 1) {
    const ms = holds(rows[index], test) ? Date.parse(rows[index].timestamp ?? '') : NaN;
    if (Number.isFinite(ms) && (newest == null || ms > newest)) newest = ms;
  }
  return newest;
}

function readRange(path, start, length) {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const got = readSync(fd, buffer, 0, length, start);
    return buffer.subarray(0, got).toString('utf8');
  } finally { closeSync(fd); }
}

/** The last turn row of a transcript, reading a larger tail when one row is longer than the first window. */
export function lastTurn(path, chat, rules, size = statSync(path).size) {
  for (let length = rules.tail_bytes; ; length *= 4) {
    const take = Math.min(size, length);
    const verdict = judge(rowsOf(readRange(path, size - take, take)), chat);
    if (verdict || take >= size || length >= rules.tail_bytes * 16) return verdict;
  }
}

/** The opening rows of a transcript: what decides skip_when. */
function headRows(path, rules) {
  return rowsOf(readRange(path, 0, Math.min(statSync(path).size, rules.head_bytes)));
}

const textOf = value => typeof value === 'string' ? value
  : Array.isArray(value) ? value.map(part => (typeof part === 'string' ? part : part?.text ?? '')).filter(Boolean).join('\n') : '';

/** A rules path (`~` is the person's home folder) as an absolute path under `home`. */
const placeIn = (home, path) => path.replace(/^~(?=\/|$)/, home);

/** Every file matched by a path given as segments, each a literal or a single-segment `*` pattern. */
export function filesOf(segments, { home, readDir = readdirSync } = {}) {
  let found = [placeIn(home, segments[0])];
  for (const part of segments.slice(1)) {
    const pattern = part.includes('*') ? new RegExp(`^${part.split('*').map(piece => piece.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`) : null;
    const next = [];
    for (const folder of found) {
      if (!pattern) { next.push(join(folder, part)); continue; }
      let names = [];
      try { names = readDir(folder); } catch { continue; }
      for (const name of names) if (pattern.test(name)) next.push(join(folder, name));
    }
    found = next;
  }
  return found;
}

const statOf = path => { try { return statSync(path); } catch { return null; } };

/**
 * When a transcript was last quiet: its last turn row's time, or the newest activity row after it (`active_ms`) when
 * that is later, or its mtime when no turn row has a time.
 */
const quietOf = (verdict, stat) => Math.max(Date.parse(verdict?.row?.timestamp ?? '') || 0, verdict?.active_ms ?? 0) || stat.mtimeMs;

/**
 * Whether a process is running. Signal 0 checks without sending: no such process is ESRCH; a process this run may not
 * signal (another account's, or any process when its boundary refuses signals) is EPERM, and it is running.
 */
export const processAlive = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
};

/** The live status files of one chat (one JSON per running process), each parsed; unreadable ones are left out. */
export function readLiveRows(live, { home }) {
  const rows = [];
  for (const file of filesOf(live.files, { home })) {
    try { rows.push(JSON.parse(readFileSync(file, 'utf8'))); } catch { /* being written, or gone */ }
  }
  return rows;
}

/**
 * The live state of each session of a chat, by session id: { working } (never a stop), { stuck: { reason, since_ms } }
 * (a stop now), or { idle } (alive and neither: judged by its transcript). Dead pids are left out.
 */
export function liveStates(live, rows, { now, isAlive = processAlive }) {
  const states = new Map();
  for (const row of rows) {
    const session = at(row, live.session_path);
    const pid = at(row, live.pid_path);
    if (typeof session !== 'string' || !Number.isInteger(pid) || pid <= 0 || !isAlive(pid)) continue;
    if ((live.working ?? []).some(test => holds(row, test))) { states.set(session, { working: true }); continue; }
    const since_ms = Number(at(row, live.since_path));
    const kindOk = !live.kinds || holds(row, live.kinds);
    const rule = kindOk ? (live.stuck ?? []).find(item => item.when.every(test => holds(row, test))) : undefined;
    if (rule && Number.isFinite(since_ms) && since_ms > 0 && now - since_ms >= rule.after_minutes * 60_000) {
      states.set(session, { stuck: { reason: fill(rule.stopped, { why: String(at(row, rule.why_path) ?? '') }), since_ms } });
    } else states.set(session, { idle: true });
  }
  return states;
}

/** Messages without a later cancellation or matching consumed message. A dequeue alone is not delivery: a host can
 * remove a queue entry and stop before putting that prompt into the conversation. The same source rows used by the
 * existing transcript keeper prove consumption, without attributing SDK or peer prompts to the person. */
export function pendingOf(rows, queued) {
  const waiting = [];
  for (const row of rows) {
    const delivered = (queued.delivered ?? []).find(rule => rule.when.every(test => holds(row, test)));
    if (delivered) {
      let text = textOf(at(row, delivered.text_path));
      const prefix = (delivered.prefixes ?? []).find(value => text.startsWith(value));
      if (prefix) text = text.slice(prefix.length);
      const i = text ? waiting.indexOf(text) : -1;
      if (i >= 0) waiting.splice(i, 1);
    }
    if (!holds(row, queued.row)) continue;
    const text = textOf(at(row, queued.text_path));
    if (holds(row, queued.enqueue)) waiting.push(text);
    else if (holds(row, queued.remove)) { const i = waiting.lastIndexOf(text); if (i >= 0) waiting.splice(i, 1); }
  }
  return waiting.length;
}

/** How many messages wait in a transcript, reading a larger tail as the window grows (as lastTurn does). */
export function queuedOf(path, rules, chat, size = statSync(path).size) {
  if (!chat.queued) return 0;
  for (let length = rules.tail_bytes; ; length *= 4) {
    const take = Math.min(size, length);
    const count = pendingOf(rowsOf(readRange(path, size - take, take)), chat.queued);
    if (take >= size || length >= rules.tail_bytes * 16) return count;
  }
}

/**
 * What this computer holds of each chat AI the rules name: its transcripts (every one, with its session id) and the
 * live state of its running sessions. Read once per check and shared by every judgment below.
 */
export function chatsHere(rules, { now, home, liveRows = readLiveRows, isAlive = processAlive }) {
  return rules.chats.map(chat => {
    const sessionPattern = new RegExp(chat.session_pattern);
    const transcripts = [];
    for (const path of filesOf(chat.transcripts, { home })) {
      const session = basename(path).match(sessionPattern)?.[1];
      if (session) transcripts.push({ path, session });
    }
    const live = chat.live ? liveStates(chat.live, liveRows(chat.live, { home }), { now, isAlive }) : new Map();
    return { chat, transcripts, live };
  });
}

/**
 * The stops of the chats active in the last look_back_hours: one per stopped chat and one per stopped lane.
 * → [{ source_id, chat, session, lane | null, reason, stopped_at, transcript, chat_transcript, queued_messages, stuck? }]
 */
export function findStops(rules, here, { now, judged = new Set() }) {
  const since = now - rules.look_back_hours * 3_600_000;
  const quietBefore = now - rules.quiet_minutes * 60_000;
  const stops = [];
  for (const { chat, transcripts, live } of here) {
    const lanePattern = chat.lane_pattern ? new RegExp(chat.lane_pattern) : null;
    // Each lane name's newest transcript on this computer, so a lane carried on elsewhere is left alone.
    const chats = [];
    const newestLane = new Map();
    for (const { path, session } of transcripts) {
      const stat = statOf(path);
      if (!stat?.isFile() || stat.mtimeMs < since) continue;
      const lanes = [];
      if (chat.lanes_folder && lanePattern) {
        const folder = join(dirname(path), ...chat.lanes_folder.map(part => part.replace('{session}', session)));
        let names = [];
        try { names = readdirSync(folder); } catch { /* a chat with no lanes */ }
        for (const name of names) {
          const lane = name.match(lanePattern)?.[1];
          const laneStat = lane ? statOf(join(folder, name)) : null;
          if (!laneStat?.isFile()) continue;
          lanes.push({ name: lane, path: join(folder, name), stat: laneStat });
          if ((newestLane.get(lane) ?? 0) < laneStat.mtimeMs) newestLane.set(lane, laneStat.mtimeMs);
        }
      }
      chats.push({ path, stat, session, lanes });
    }
    for (const item of chats) {
      const source_id = `${chat.source_prefix}${item.session}`;
      const head = headRows(item.path, rules);
      if (chat.skip_when.some(test => head.some(row => holds(row, test)))) continue;
      const state = live.get(item.session);
      if (state?.working) continue;
      const verdict = lastTurn(item.path, chat, rules, item.stat.size);
      // A deliberate stop fences the whole chat, including older failed helper lanes and stale board ownership.
      // A later request replaces this last-turn verdict and can be recovered in the normal way.
      if (verdict?.intentional_stop) continue;
      const base = { source_id, chat: chat.id, session: item.session, chat_transcript: item.path };
      if (state?.stuck) {
        stops.push({ ...base, lane: null, reason: state.stuck.reason, stopped_at: new Date(state.stuck.since_ms).toISOString(),
          transcript: item.path, queued_messages: queuedOf(item.path, rules, chat), stuck: true });
        continue;
      }
      const laneVerdicts = item.lanes.map(lane => lastTurn(lane.path, chat, rules, lane.stat.size));
      const quietMs = Math.max(quietOf(verdict, item.stat), ...item.lanes.map((lane, i) => quietOf(laneVerdicts[i], lane.stat)));
      if (quietMs > quietBefore) continue;
      // An idle live session is judged only by the rows that say they hold for one (idle_too).
      const applies = found => found?.stopped && (!state?.idle || found.idle_too);
      const ready = found => applies(found) && (found.resumes_at_ms ?? 0) + rules.after_reset_minutes * 60_000 <= now;
      let remainsStopped = applies(verdict);
      const stopOf = (found, path, lane) => ({ ...base, lane, reason: found.stopped,
        stopped_at: found.row.timestamp ?? new Date(statOf(path)?.mtimeMs ?? now).toISOString(), transcript: path,
        queued_messages: queuedOf(path, rules, chat) });
      if (ready(verdict)) stops.push(stopOf(verdict, item.path, null));
      for (const [i, lane] of item.lanes.entries()) {
        if (lane.stat.mtimeMs < since || newestLane.get(lane.name) > lane.stat.mtimeMs) continue;
        remainsStopped ||= applies(laneVerdicts[i]);
        if (ready(laneVerdicts[i])) stops.push(stopOf(laneVerdicts[i], lane.path, lane.name));
      }
      // Waiting for a usage limit's reset is not evidence of recovery. Otherwise the same stop is closed now and
      // reopened after reset, creating another recovery run for work whose state never changed.
      if (!remainsStopped) judged.add(source_id);
    }
  }
  return stops;
}

/** The stops grouped into one entry per chat: its own stop (or its lanes' words when only lanes stopped) and its lanes. */
export function sessionsOf(stops, rules) {
  const sessions = new Map();
  for (const stop of stops) {
    const entry = sessions.get(stop.source_id) ?? { source_id: stop.source_id, chat: stop.chat, session: stop.session,
      kind: 'stopped', reason: null, stopped_at: null, transcript: stop.chat_transcript, queued_messages: 0, stuck: false,
      lanes: [], board_rows: [] };
    if (stop.lane) {
      entry.lanes.push({ lane: stop.lane, reason: stop.reason, stopped_at: stop.stopped_at, transcript: stop.transcript });
    } else {
      Object.assign(entry, { reason: stop.reason, stopped_at: stop.stopped_at, queued_messages: stop.queued_messages, stuck: Boolean(stop.stuck) });
    }
    sessions.set(stop.source_id, entry);
  }
  for (const entry of sessions.values()) {
    if (entry.reason !== null) continue;
    // Only lanes stopped: the chat's stop is its newest lane's, in the rules' words.
    const newest = entry.lanes.reduce((a, b) => (Date.parse(b.stopped_at) > Date.parse(a.stopped_at) ? b : a));
    entry.reason = fill(rules.lanes_stopped, { lanes: entry.lanes.map(lane => lane.lane).join(', '), reason: newest.reason });
    entry.stopped_at = newest.stopped_at;
  }
  return sessions;
}

/** The newest transcript on this computer whose session id starts with `prefix`, with its chat. */
function transcriptStartingWith(here, prefix) {
  let best = null;
  for (const { chat, transcripts, live } of here) {
    for (const { path, session } of transcripts) {
      if (!session.startsWith(prefix)) continue;
      const stat = statOf(path);
      if (stat?.isFile() && (!best || stat.mtimeMs > best.stat.mtimeMs)) best = { chat, live, path, session, stat };
    }
  }
  return best;
}

/**
 * Add each open board row to the entry of the chat it names, when that chat has no live session here and its
 * transcript has been quiet quiet_minutes. A chat found only this way is an entry of kind `gone`.
 */
export function addBoardRows(sessions, here, rules, { now, board_rows }) {
  for (const row of board_rows) {
    if (typeof row?.id !== 'string' || typeof row?.session !== 'string' || !row.session) continue;
    const found = transcriptStartingWith(here, row.session);
    if (!found || found.live.has(found.session)) continue;
    if (found.chat.skip_when.some(test => headRows(found.path, rules).some(row => holds(row, test)))) continue;
    const verdict = lastTurn(found.path, found.chat, rules, found.stat.size);
    if (verdict?.intentional_stop) continue;
    const quietMs = quietOf(verdict, found.stat);
    if (now - quietMs < rules.quiet_minutes * 60_000) continue;
    const source_id = `${found.chat.source_prefix}${found.session}`;
    const entry = sessions.get(source_id) ?? { source_id, chat: found.chat.id, session: found.session, kind: 'gone',
      reason: fill(rules.gone_with_board_rows, {}), stopped_at: new Date(quietMs).toISOString(), transcript: found.path,
      queued_messages: queuedOf(found.path, rules, found.chat), stuck: false, lanes: [], board_rows: [] };
    if (!entry.board_rows.includes(row.id)) entry.board_rows.push(row.id);
    sessions.set(source_id, entry);
  }
  return sessions;
}

/**
 * The chats an earlier finding named that are no longer stopped, each with the evidence: working again, a turn row
 * newer than the stop that finished, (kind `gone`) no open board row names it any more, or it was judged this check (active in the
 * look-back window) and neither it nor any of its lanes is stopped. Every other open chat is still stopped.
 * → [{ source_id, why, at }]
 */
export function settledOf(open, sessions, here, rules, { now, judged = new Set() }) {
  const settled = [];
  for (const row of open) {
    if (typeof row?.source_id !== 'string' || sessions.has(row.source_id)) continue;
    const place = here.find(({ chat }) => row.source_id.startsWith(chat.source_prefix));
    if (!place) continue;
    const session = row.source_id.slice(place.chat.source_prefix.length);
    if (place.live.get(session)?.working) { settled.push({ source_id: row.source_id, why: rules.settled.working, at: new Date(now).toISOString() }); continue; }
    const stoppedMs = Date.parse(row.stopped_at ?? '');
    const path = typeof row.transcript === 'string' && place.transcripts.some(item => item.path === row.transcript) ? row.transcript
      : place.transcripts.find(item => item.session === session)?.path;
    const stat = path ? statOf(path) : null;
    const verdict = stat?.isFile() ? lastTurn(path, place.chat, rules, stat.size) : null;
    const turnMs = Date.parse(verdict?.row?.timestamp ?? '');
    if (verdict?.intentional_stop) {
      settled.push({ source_id: row.source_id, why: rules.settled.intentional_stop, at: verdict.row.timestamp ?? new Date(now).toISOString(), intentional_stop: true });
    } else if (verdict?.finished && Number.isFinite(turnMs) && Number.isFinite(stoppedMs) && turnMs > stoppedMs) {
      settled.push({ source_id: row.source_id, why: fill(rules.settled.answered, { at: verdict.row.timestamp }), at: verdict.row.timestamp });
    } else if (row.kind === 'gone') {
      settled.push({ source_id: row.source_id, why: rules.settled.board_rows_closed, at: new Date(now).toISOString() });
    } else if (judged.has(row.source_id)) {
      // Judged this check and found neither stopped nor with stopped lanes: its stopped lanes went on, or it moves again.
      settled.push({ source_id: row.source_id, why: rules.settled.not_stopped, at: new Date(now).toISOString() });
    }
  }
  return settled;
}

/** One check: every stopped chat with its lanes and board rows, and the chats of `open` that settled. */
export function findStoppedChats(rules, { now = Date.now(), home, open = [], board_rows = [], liveRows, isAlive } = {}) {
  if (typeof home !== 'string' || !home.startsWith('/')) throw new Error('give home, the person\'s home folder as an absolute path');
  const here = chatsHere(rules, { now, home, liveRows, isAlive });
  const judged = new Set();
  const sessions = addBoardRows(sessionsOf(findStops(rules, here, { now, judged }), rules), here, rules, { now, board_rows });
  return { checked_at: new Date(now).toISOString(), stopped: [...sessions.values()], settled: settledOf(open, sessions, here, rules, { now, judged }) };
}

// node harness/wake-handlers/wake-stopped-chats.mjs < input.json   one check, its answer as one JSON line on standard output.
const isEntryScript = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
if (isEntryScript()) {
  const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
  const answer = findStoppedChats(readRules(), { home: input.home, open: input.open ?? [], board_rows: input.board_rows ?? [] });
  process.stdout.write(`${JSON.stringify(answer)}\n`);
}
