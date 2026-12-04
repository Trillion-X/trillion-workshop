// tools/tell-when-a-wake-cannot-run-here/do-work/tell.mjs
//
// The container tool `tool:tell-when-a-wake-cannot-run-here` (what-this-tool-does-and-how-to-run-it.json). One run, on the
// computer whose engine runs it:
//   1. asks its own engine, on the run's door (descriptor 3), for the switched-on wakes that start no run here
//      (`wake:list {cannot_run_here: true, after?, limit?}`, every page; trillion-rust ccd3fe96c and the switch read after
//      it). The engine answers names only: {tool, id} for a tool that does not run here, {tool, id, not_listed: true} for a
//      tool no row lists, and `switch_not_standing: true` (with `runs_here: true` when its tool runs here) for a switch that
//      no longer stands on what its card declares now, so the wake starts no run. The run's card holds the one right that
//      call needs ({at: @own-records, id: wakes-that-cannot-run, operations: [wake:list]}).
//   2. asks each other computer the input names whether it answers as itself: the answer check, `tools:list` with exactly
//      the engine's answer-check input (trillion-rust src/secrets/run_route.json `answer_check`), pinned to it. The engine
//      sends a woken run's answer check through the meeting point by the run's route, the meeting point passes it to
//      exactly that computer as a call (never as a whole list it answers itself), and that computer checks the route
//      against its own names before it answers. The check runs no tool, so a computer that serves no tools answers it at
//      once with an empty list; a computer the meeting point does not carry, one that does not answer, and one that answers
//      as another computer (its names do not include the route's) all come back refused, with the words of who refused.
//   3. keeps the findings as rows of the person's own calendar tasks table, exactly as ai-command-center
//      .claude/hooks/lib/runs_here_alarm.py kept them (same ids, placed_by, pursuit, assignees, reopen and close):
//      a tool with a switched-on wake here that does not run here is a finding given to this computer's owner, and so is
//      each switched-on wake here whose switch does not stand (`<computer>-<tool>-<wake>-switch-not-standing`); another
//      computer that did not answer as itself is `<computer>-unreachable`; a run that could not read its own wakes is
//      `<computer>-cannot-read-its-wakes`. This run closes only what it can judge: this computer's own findings (never
//      its own -unreachable, which only another computer can judge) once its list was read, and another computer's
//      -unreachable once that computer answered.
//
//   4. on its own computer only, when the input names `share_probe` (the identity of a small file kept in Files): makes a
//      120-second share of it through tool:your-files (share_file, on the run's own door: the link is one THIS computer's
//      Files session made), reads `Range: bytes=0-0` from the link through tool:read-the-first-byte-of-a-share-link (a
//      keyless sibling, a public reader whose card names no host; this run holds the findings store's connection, and a process
//      that holds a value reaches only the hosts every value it holds may go to), and takes the share back (stop_share),
//      always. A status other than 206, a share that is not made, or a route that does not answer is
//      `<computer>-share-route`, given to the computer's owner, reopened when it happens again and closed by this run's
//      own close once the route answers 206. Each engine runs the tool for itself, so a run looks only at its own computer's
//      share route. A share link carries its key: no output of the run (answer, refusal words, stderr, a thrown error, a
//      finding's text) carries one (redact.mjs).
//
// Nothing here names a computer, an owner, a store or a table: they are the run's input (read-data/settings.json holds
// only how the run reads and reaches). The store's connection is the held value its card puts on descriptor 4
// (credential_name), reached through the run's own proxy.
//
// Answers one JSON object: {here, computers, findings_opened, findings_closed, seconds}. A door that refuses is said in
// `computers` (and kept as a finding), never thrown; a store that refuses fails the run, so the step that ran it fails.
import { readFileSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { redact } from './redact.mjs';

const SETTINGS = JSON.parse(readFileSync(new URL('../read-data/settings.json', import.meta.url), 'utf8'));
const THIS_TOOL = 'tool:tell-when-a-wake-cannot-run-here';
const RECORDS_FD = 3;
const CONNECTION_FD = 4;
const OWN_RECORDS = '@own-records';
const WORKSHOP_TOOLS = '@tools';
/** A computer pin as a workflow step names one (trillion-x workflow-core AskComputer): letters, digits, - and _. */
const PLAIN_COMPUTER = /^[A-Za-z0-9_-]{1,128}$/;
/** A table name, schema-qualified or not: plain SQL names only, so it can be written into a statement. */
const PLAIN_TABLE = /^[a-z_][a-z0-9_]{0,62}(\.[a-z_][a-z0-9_]{0,62})?$/;

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim() !== '';

/** The run's input, checked: {here, others, owners, credential_name, findings: {table, pursuit, placed_by}, time_zone,
 *  why, share_probe?}. `others` leaves `here` and repeats out. Throws with words naming the field that is wrong. */
export function readInput(input) {
  if (!plain(input)) throw new Error('The input is one object.');
  const { here, others, owners, credential_name: credentialName, findings, time_zone: timeZone } = input;
  const why = input.why ?? 'every 10 minutes';
  if (!text(here) || !PLAIN_COMPUTER.test(here)) throw new Error('here is this computer\'s pin: letters, digits, - and _.');
  if (!Array.isArray(others) || others.some(other => !text(other) || !PLAIN_COMPUTER.test(other))) {
    throw new Error('others is a list of the other computers\' pins: letters, digits, - and _.');
  }
  if (!plain(owners) || !text(owners['*']) || Object.values(owners).some(owner => !text(owner))) {
    throw new Error('owners gives each computer\'s owner by its pin, and "*" for any other.');
  }
  if (!text(credentialName)) throw new Error('credential_name is the held name of the findings store\'s connection.');
  if (!plain(findings) || !PLAIN_TABLE.test(findings.table ?? '') || !text(findings.pursuit) || !text(findings.placed_by)) {
    throw new Error('findings is {table (a plain SQL name), pursuit, placed_by}.');
  }
  const zoneWords = 'time_zone is an IANA zone, like America/Chicago.';
  if (!text(timeZone)) throw new Error(zoneWords);
  try { new Intl.DateTimeFormat('en-US', { timeZone }); } catch { throw new Error(zoneWords); }
  if (!text(why)) throw new Error('why, when given, says why this look ran.');
  const shareProbe = input.share_probe ?? null;
  if (shareProbe !== null && !text(shareProbe)) throw new Error('share_probe, when given, is the name or identity of the file shared to look at the share route.');
  return { here, others: [...new Set(others)].filter(other => other !== here), owners, credentialName, findings, timeZone, why, shareProbe };
}

/** The run's door, from the descriptor the engine wrote on fd 3: {url, capability, resource?, tools_resource?}. */
export function readDoor(descriptor = RECORDS_FD) {
  const door = JSON.parse(readFileSync(descriptor, 'utf8'));
  if (!text(door?.url) || !text(door?.capability)) throw new Error('This run was not handed a door on descriptor 3.');
  return door;
}

/** The plain call route of the engine a run's descriptor names (the descriptor may still name the MCP route). */
export const plainCallUrl = url => url.replace(/\/mcp$/, '/call');

/** A refused call as {code, why, words}: the engine's code, the detail's own `why` when it gives one, and its words
 *  (src/calls.rs answer_plain: {request_key, code, detail, cause, outcome}; a shape refusal {error: call_refused, said}). */
export function refusalOf(reply, status) {
  const detail = reply?.detail;
  const code = text(reply?.code) ? reply.code : text(reply?.error) ? reply.error : `HTTP ${status}`;
  const why = plain(detail) && text(detail.why) ? detail.why : code;
  const words = [plain(detail) ? detail.words : detail, reply?.said, reply?.message].find(text) ?? code;
  return { code, why, words: String(words).slice(0, 600) };
}

/** One call on the run's door: {answer} when it answered, {refused: {code, why, words}} when not. Never throws. */
export async function callDoor(door, { address, method, input, key, pins = null, timeoutMs }, fetchImpl = fetch) {
  const body = JSON.stringify({ address, method, request_key: key, input, ...(pins ? { pins } : {}) });
  const signal = AbortSignal.timeout(timeoutMs);
  let response;
  let raw;
  try {
    response = await fetchImpl(plainCallUrl(door.url), { method: 'POST', body, signal,
      headers: { authorization: `Bearer ${door.capability}`, 'content-type': 'application/json' } });
    raw = await response.text();
  } catch (error) {
    return { refused: signal.aborted
      ? { code: 'door_timeout', why: 'door_timeout', words: `the door did not answer ${method} within ${timeoutMs} ms` }
      : { code: 'door_not_reached', why: 'door_not_reached', words: `the door was not reached: ${String(error?.message ?? error).slice(0, 300)}` } };
  }
  let reply = null;
  try { reply = JSON.parse(raw || 'null'); } catch { reply = null; }
  if (!response.ok || !plain(reply)) return { refused: refusalOf(reply, response.status) };
  return { answer: reply };
}

/** The switched-on wakes whose tool does not run on this computer, every page: {wakes} or {refused}. */
export async function wakesThatCannotRun(door, ask) {
  const wakes = [];
  const asked = new Set();
  const run = randomUUID();
  let after = null;
  for (let page = 0; page < SETTINGS.most_pages; page += 1) {
    const input = { cannot_run_here: true, limit: SETTINGS.page_limit, ...(after ? { after } : {}) };
    const { answer, refused } = await ask({ address: door.resource ?? OWN_RECORDS, method: 'wake:list', input,
      key: `runs-here:wake-list:${run}:${page}`, timeoutMs: SETTINGS.door_timeout_ms });
    if (refused) return { refused };
    if (!Array.isArray(answer.wakes)) return { refused: { code: 'no_wakes_list', why: 'no_wakes_list', words: 'wake:list answered no wakes list' } };
    wakes.push(...answer.wakes.filter(wake => plain(wake) && text(wake.tool) && text(wake.id)));
    after = text(answer.next) ? answer.next : null;
    if (!after) return { wakes };
    if (asked.has(after)) return { refused: { code: 'page_repeated', why: 'page_repeated', words: `wake:list answered the page after ${after} twice` } };
    asked.add(after);
  }
  return { refused: { code: 'too_many_pages', why: 'too_many_pages', words: `wake:list answered more than ${SETTINGS.most_pages} pages` } };
}

const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The wakes grouped: {cannot_run: [{tool, wakes}], not_listed: [{tool, wakes}], switch_not_standing: [{tool, wake}]}, each
 *  in tool order, ids sorted. A wake whose tool runs here (`runs_here: true`) is named only for its switch. */
export function byTool(wakes) {
  const group = list => [...list.reduce((tools, wake) => tools.set(wake.tool, [...(tools.get(wake.tool) ?? []), wake.id]), new Map())]
    .sort(([a], [b]) => byName(a, b)).map(([tool, ids]) => ({ tool, wakes: [...new Set(ids)].sort() }));
  const unstood = [...new Map(wakes.filter(wake => wake.switch_not_standing === true)
    .map(wake => [`${wake.tool}\u0000${wake.id}`, { tool: wake.tool, wake: wake.id }])).values()]
    .sort((a, b) => byName(a.tool, b.tool) || byName(a.wake, b.wake));
  return { cannot_run: group(wakes.filter(wake => wake.not_listed !== true && wake.runs_here !== true)),
    not_listed: group(wakes.filter(wake => wake.not_listed === true)), switch_not_standing: unstood };
}

/** Whether `other` answers as itself: the answer check pinned to it (a list that runs no tool). {answered: true} or
 *  {answered: false, why, words}. */
export async function answers(door, ask, other) {
  const { answer, refused } = await ask({ address: door.tools_resource ?? WORKSHOP_TOOLS, method: 'tools:list',
    input: SETTINGS.answer_check, key: `runs-here:answer-check:${other}:${randomUUID()}`, pins: [other],
    timeoutMs: SETTINGS.answer_check_timeout_ms });
  if (refused) return { answered: false, why: refused.why, words: refused.words };
  if (Array.isArray(answer.tools)) return { answered: true };
  return { answered: false, why: 'no_tools_list', words: `the answer check was answered without a tools list: ${JSON.stringify(answer).slice(0, 300)}` };
}

/** One share look: a short share of `probe` made through this computer's own Files session, its first byte read from the
 *  share route, and the share taken back, always. {status} (206 when the route serves a byte range), or {status: null,
 *  words} when the share was not made or nothing answered; {status, words?} otherwise. The link carries its key, so it is
 *  never kept or said: every word said here is redacted. Ports runs_here_alarm.py `share_route`. */
export async function shareRoute(door, ask, probe) {
  const run = randomUUID();
  const files = async (name, argumentsOf) => {
    const { answer, refused } = await ask({ address: door.tools_resource ?? WORKSHOP_TOOLS, method: 'tools:run',
      input: { tool: SETTINGS.files_tool, call: { name, arguments: argumentsOf } }, key: `runs-here:share:${run}:${name}`,
      timeoutMs: SETTINGS.share_call_timeout_ms });
    if (refused) return { content: {}, said: refused.words };
    const content = answer.result?.structuredContent;
    return { content: plain(content) ? content : {}, said: answer.result?.isError ? JSON.stringify(content ?? answer.result) : null };
  };
  const { content: made, said } = await files('share_file', { name_or_identity: probe, seconds: SETTINGS.share_seconds });
  if (!text(made.url)) {
    return { status: null, words: redact(`share_file made no link: ${said ?? made.code ?? made.detail ?? 'no url'}`).slice(0, 600) };
  }
  const host = new URL(made.url).host;
  try {
    const { answer, refused } = await ask({ address: door.tools_resource ?? WORKSHOP_TOOLS, method: 'tools:run',
      input: { tool: SETTINGS.first_byte_tool, input: { url: made.url } }, key: `runs-here:share:${run}:first-byte`,
      timeoutMs: SETTINGS.first_byte_call_timeout_ms });
    if (refused) return { status: null, host, words: redact(`the share route was not read: ${refused.words}`).slice(0, 600) };
    const { status, words } = plain(answer.result) ? answer.result : {};
    if (answer.exit_code || !Number.isInteger(status)) {
      return { status: null, host, words: redact(words ?? `the first-byte read answered no status: ${JSON.stringify(answer.error ?? answer.result ?? answer)}`).slice(0, 600) };
    }
    return text(words) ? { status, host, words: redact(words).slice(0, 600) } : { status, host };
  } finally {
    if (text(made.share)) await files('stop_share', { id: made.share });
  }
}

/** What this run sees: this computer's wakes that start no run here (and its share route, when the input names a probe),
 *  and whether each other computer answers as itself. */
export async function look(door, ask, input) {
  const own = await wakesThatCannotRun(door, ask);
  const computers = { [input.here]: own.refused
    ? { here: true, answered: false, refused: own.refused.code, words: own.refused.words }
    : { here: true, answered: true, ...byTool(own.wakes),
      ...(input.shareProbe ? { share_route: await shareRoute(door, ask, input.shareProbe) } : {}) } };
  const reached = await Promise.all(input.others.map(other => answers(door, ask, other)));
  input.others.forEach((other, at) => { computers[other] = reached[at]; });
  return computers;
}

/** A computer or tool name as the part of a finding id (runs_here_alarm.py `slug`). */
export const slug = value => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120);

/** The id of this check's finding about `part` (a tool, `unreachable`, `cannot-read-its-wakes`) on `computer`. */
export const findingId = (computer, part) => `${SETTINGS.finding_id_start}${slug(computer)}-${slug(part)}`;

/** `now` as the person reads a time: "9:41 PM CST Dec 3 2026" in their zone. */
export function timeWords(now, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit', hour12: true,
    timeZoneName: 'short', month: 'short', day: 'numeric', year: 'numeric' }).formatToParts(now).map(part => [part.type, part.value]));
  return `${parts.hour}:${parts.minute} ${parts.dayPeriod} ${parts.timeZoneName} ${parts.month} ${parts.day} ${parts.year}`;
}

/** Open each finding that holds and close this check's open findings that no longer hold, in one transaction through
 *  `query(sql, params) -> {rows}`: {opened, closed}. */
export async function keep(query, input, computers, now = new Date()) {
  const { table, pursuit, placed_by: placedBy } = input.findings;
  const by = `${THIS_TOOL} on ${input.here} (${input.why}) at ${timeWords(now, input.timeZone)}`;
  const opened = [];
  const closed = [];
  const open = async (computer, part, title, description, plainTitle, plainDetail) => {
    const id = findingId(computer, part);
    [title, description, plainTitle, plainDetail] = [title, description, plainTitle, plainDetail].map(redact);
    await query(`INSERT INTO ${table} (id, title, description, status, pursuit, placed_by, assignee, plain_title, plain_detail) `
      + `VALUES ($1, $2, $3, 'To do', $4, $5, $6, $7, $8) ON CONFLICT (id) DO UPDATE SET status = 'To do', title = excluded.title, `
      + 'description = excluded.description, assignee = excluded.assignee, plain_title = excluded.plain_title, plain_detail = '
      + `excluded.plain_detail WHERE ${table}.status <> 'To do'`,
    [id, title, `${description}\n\nFound by ${by}.`, pursuit, placedBy, input.owners[computer] ?? input.owners['*'], plainTitle, plainDetail]);
    opened.push(id);
  };
  const close = async (id, words) => {
    const { rows } = await query(`UPDATE ${table} SET status = 'Done', description = description || $1 WHERE id = $2 AND placed_by = $3 `
      + "AND status = 'To do' RETURNING id", [`\n\nClosed by ${by}: ${words}`, id, placedBy]);
    if (rows?.length) closed.push(id);
  };

  await query('BEGIN', []);
  try {
    for (const [computer, place] of Object.entries(computers).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (place.here && !place.answered) {
        await open(computer, SETTINGS.cannot_read_its_wakes, `The runs-here check on ${computer} cannot read its own wakes`,
          `${THIS_TOOL} asked ${computer}'s own engine for its switched-on wakes whose tool does not run there (wake:list `
          + `cannot_run_here), and it was refused: ${place.words} (${place.refused}). Until it reads them, nothing tells when a wake `
          + 'there cannot run.', `The runs-here check on ${computer} cannot read its wakes`,
          'Give the tool\'s run what its card asks (the wakes-that-cannot-run right on an engine that has cannot_run_here, its '
          + 'workflow\'s wake switched on by the account\'s own person); this closes when it reads them.');
        continue;
      }
      if (!place.here && !place.answered) {
        await open(computer, SETTINGS.unreachable, `${computer} does not answer as itself`,
          `A run on ${input.here} asked ${computer}'s engine to answer the run's answer check (tools:list, pinned to it, through `
          + `the meeting point by the run's route), and it was not answered by ${computer}: ${place.words} (${place.why}). A computer `
          + 'that does not answer as itself runs none of its wakes as far as anyone can tell.', `${computer} does not answer as itself`,
          'Read the computer\'s engine and carrier (its health, its computer id, whether the meeting point carries it, its vault '
          + 'route keys); this closes when it answers as itself.');
        continue;
      }
      if (!place.here) {
        await close(findingId(computer, SETTINGS.unreachable), `${computer} answered a run from ${input.here} as itself.`);
        continue;
      }
      for (const item of place.switch_not_standing) {
        // The wake id alone can repeat across tools (several tools declare a "daily"), so the tool is in the id too.
        await open(computer, `${item.tool}-${item.wake}-${SETTINGS.switch_not_standing}`,
          `The switch of ${item.wake} (${item.tool}) on ${computer} no longer stands, so it starts no run`,
          `wake:list on ${computer} says the wake ${item.wake} of ${item.tool} is switched on but its switch does not stand `
          + '(switch_stands false): its card changed in a way that widens what the switch agreed to (a new right, needs_input or '
          + 'field), so the engine starts no run of it until the owner switches it on again with the input it needs. Dec 3 2026, '
          + "6:52-9:45 PM CST: a-workflow-was-chosen's switch stopped standing after its card added needs_input this_computer, "
          + 'and no workflow started anywhere.', `${item.wake} on ${computer} is switched on but starts nothing`,
          'Read what the card now needs (wake:list shows needs_input), switch the wake on again with it; this closes by itself '
          + 'on the next look.');
      }
      const share = place.share_route;
      if (share && share.status !== 206) {
        await open(computer, SETTINGS.share_route, `A share link made on ${computer} does not give its first byte (answered ${share.status})`,
          `A ${SETTINGS.share_seconds}-second share of the probe file made through ${computer}'s own Files session, read with `
          + `Range: ${SETTINGS.first_byte_range}, answered ${share.status} instead of 206`
          + `${share.words ? ` (${share.words})` : ''}. Every share link made there is then unreadable by whoever it was sent to.`,
          `Share links made on ${computer} do not open`,
          `Read the share route's log for that computer's links (${share.host ?? 'its Files share host'}); this closes when a probe share made `
          + 'there answers 206.');
      }
      for (const item of place.cannot_run) {
        await open(computer, item.tool, `${item.tool} cannot run on ${computer}, and ${item.wakes.length} switched-on wake(s) need it`,
          `${computer}'s own engine says ${item.tool} does not run there (tools:list runs_here false): a program or package its card `
          + `always needs is not on that computer and not pinned for its system. Its switched-on wakes there fail at every fire: `
          + `${item.wakes.join(', ')}.`, `${item.tool} cannot run on ${computer}`,
          'Give the computer what the card needs (or pin it for its system), or make the card name it only for the runs that need '
          + 'it (invoke.programs_named_by_input); then this closes by itself.');
      }
      const unreachable = findingId(computer, SETTINGS.unreachable);
      const { rows } = await query(`SELECT id FROM ${table} WHERE placed_by = $1 AND status = 'To do' AND id LIKE $2`,
        [placedBy, `${SETTINGS.finding_id_start}${slug(computer)}-%`]);
      for (const { id } of rows ?? []) {
        if (opened.includes(id) || id === unreachable) continue;
        await close(id, `${computer} reads its own wakes, and the tool runs there again or no switched-on wake there needs it.`);
      }
    }
    await query('COMMIT', []);
  } catch (error) {
    await query('ROLLBACK', []).catch(() => {});
    throw error;
  }
  return { opened, closed };
}

/** A pg client of the findings store, through the run's proxy when the engine names one. pg loads here, not at import, so
 *  the tests run where it is not installed. */
async function connectTo(connection, proxy = process.env.HTTPS_PROXY) {
  const { default: pg } = await import('pg');
  const stream = proxy
    ? (await import('../../run-sql-in-my-database/do-work/through-the-run-proxy.mjs')).throughProxy(proxy)
    : undefined;
  const client = new pg.Client({ connectionString: connection, ...(stream ? { stream } : {}), statement_timeout: SETTINGS.statement_timeout_ms });
  await client.connect();
  return client;
}

/** One look: read, check the others, keep. `connect(connection)` opens the store (a client with query and end). */
export async function runTell({ input, door, connection, fetchImpl = fetch, connect = connectTo, now = () => new Date() }) {
  const started = Date.now();
  const read = readInput(input);
  const ask = call => callDoor(door, call, fetchImpl);
  const computers = await look(door, ask, read);
  const client = await connect(connection);
  try {
    const { opened, closed } = await keep((sql, params) => client.query(sql, params), read, computers, now());
    return { here: read.here, computers, findings_opened: opened, findings_closed: closed, seconds: Math.round((Date.now() - started) / 100) / 10 };
  } finally {
    await client.end();
  }
}

/** One run of the tool as the engine starts it: the input on stdin, the door on descriptor 3, the findings store's connection
 *  on descriptor 4. Answers the exit code. Nothing it writes, on stdout or on stderr, carries a share link's key. */
export async function main(io = {}) {
  const { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, takeDoor = readDoor,
    takeConnection = () => readFileSync(CONNECTION_FD, 'utf8'), ...rest } = io;
  try {
    const chunks = [];
    for await (const chunk of stdin) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const connection = takeConnection().trim();
    if (!connection) throw new Error('This run was not handed the findings store\'s connection on descriptor 4 (credential_name).');
    stdout.write(`${redact(JSON.stringify(await runTell({ input, door: takeDoor(), connection, ...rest })))}\n`);
    return 0;
  } catch (error) {
    stderr.write(`${redact(error?.message ?? error)}\n`);
    return 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
