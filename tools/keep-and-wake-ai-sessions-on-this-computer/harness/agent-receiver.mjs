// A harness receiver (a client program on the agent's own computer, like extension/ and ios/, never part of the hosted
// service): keeps one agent reachable, so work handed to it wakes it instead of it asking again and again.
//   node harness/agent-receiver.mjs --agent-id <id> --name <name> --description <what it does> --port <port>
//     --public-url <https address that reaches this port> [--origin <Trillion address>]
//     [--source-id <exact chat id>] [--work "<command>" | --wake "<command>"]
//     [--verify-source-return "<command>"] [--on-finished "<command>"]
//     [--on "<event type>=<command>"]... [--presence-minutes 4]
//     [--keychain-item <name>] [--fail-first <n>]
// The account's personal key is read from the macOS Keychain item named by --keychain-item, or else the first line of
// stdin; it stays in this process's memory. On start the agent publishes with its delivery address and a new delivery
// secret (kept in memory only). Then:
//   handoff.created   take_work for that handoff; when taken, --work runs with the job as JSON on stdin, and its
//                     output becomes the result of finish_work; a failing command stays unfinished for recovery
//   handoff.finished  read_handoff; --on-finished runs with the finished handoff as JSON on stdin
//   any other type    the command given for it with --on runs with the event as JSON on stdin (for example a run
//                     request for a tool on this computer: the command reads what to run from the event's owner,
//                     runs it here); when its last output line is {"reply":{"type","summary","refs"}}, this receiver
//                     sends that event back to the sender about the same subject, once per event (the command never
//                     holds the account key); a type with no command is logged only
// Every --presence-minutes it reports it is present (agent_presence) and renews its capacity; neither returns work.
// Each event is checked against its signature and saved before 202; unfinished events replay after restart or presence,
// within the delivery rail's existing retry budget and backoff. Account reads before a command do not consume
// attempts. Once a command produces a result, only the original claim and result may confirm a lost finish.
// Exhaustion or interruption during a work command remains a failed receipt, never completion.
// An identical retry retains that budget. Changed content under an existing id returns 409 and an exhausted or
// unreadable receipt returns 503. A resend alone cannot establish that repeating the original effect is safe.
// --fail-first answers the first n events
// with 503, to show that the service tries again. One JSON line per thing that happened goes to stdout.
import { createServer } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { deliveryHolds, signDelivery } from '../src/agent-delivery.mjs';
import { placeOf } from './support-place.mjs';
import { receiverInbox } from './receiver-inbox.mjs';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { accountOrigin, requireAccountKey } from './account-key.mjs';

const pairs = process.argv.slice(2).reduce((found, value, index, all) => (value.startsWith('--') ? [...found, [value.slice(2), all[index + 1]?.startsWith('--') || all[index + 1] === undefined ? 'true' : all[index + 1]]] : found), []);
const args = Object.fromEntries(pairs.filter(([name]) => name !== 'on'));
// Which command wakes for which event type: DATA given on the command line, never a list in this file.
const handlers = new Map(pairs.filter(([name]) => name === 'on').map(([, value]) => [value.slice(0, value.indexOf('=')), value.slice(value.indexOf('=') + 1)]));
const need = name => args[name] ?? (() => { throw new Error(`--${name} is needed.`); })();
const origin = accountOrigin({ asked: args.origin });
const agentId = need('agent-id');
if (args.work && args.wake) throw new Error('Choose --work or --wake, not both.');
if (args.wake && !args['source-id']) throw new Error('--wake needs the exact --source-id.');
const takesWork = Boolean(args.work || args.wake);
const inbox = receiverInbox(join(placeOf('{support}/agent-receiver'), agentId.replace(/[^A-Za-z0-9_-]/g, '_')));
const log = entry => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), agent_id: agentId, ...entry })}\n`);
// What this receiver can never act on: the event stays settled instead of pending, so it is not read again.
class NotForThisReceiver extends Error {}
class CommandFailed extends Error {}

async function readKey() {
  if (args['keychain-item']) return requireAccountKey({ item: args['keychain-item'], timeout: 0 });
  for await (const line of createInterface({ input: process.stdin })) return line.trim();
  throw new Error('No personal key on stdin.');
}
const key = await readKey();

async function call(path, body) {
  const answer = await fetch(`${origin}/mcp/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
  const value = await answer.json();
  if (!answer.ok) throw new Error(`${path}: ${value.error ?? answer.status}`);
  return value;
}

async function signedCall(path, body) {
  const raw = JSON.stringify(body);
  const answer = await fetch(`${origin}/mcp/api${path}`, { method: 'POST', headers: {
    'content-type': 'application/json', authorization: `Bearer ${key}`, 'trillion-source-signature': signDelivery(secret, raw),
  }, body: raw });
  const value = await answer.json();
  if (!answer.ok) throw new Error(`${path}: ${value.error ?? answer.status}`);
  return value;
}

function run(command, input) {
  return new Promise(resolve => {
    const child = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let inputError = null;
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', error => resolve({ code: -1, out: out.trim(), err: error.message }));
    // A command can exit before reading its input. Its exit status still decides success; a broken stdin pipe must
    // not crash the receiver and lose every other pending delivery with it.
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') inputError = error; });
    child.on('close', code => resolve({ code: inputError && code === 0 ? -1 : code, out: out.trim(), err: inputError?.message ?? err.trim() }));
    child.stdin.end(JSON.stringify(input));
  });
}

const published = await call('/agents/publish', { agent_id: agentId, name: need('name'), description: need('description'), harness: args.harness ?? 'agent receiver', where: args.where ?? 'a harness receiver', ...(args['source-id'] ? { source_id: args['source-id'] } : {}), takes_work: takesWork, delivery: { url: need('public-url') }, rotate_delivery_secret: true, capacity: { max_concurrent: takesWork ? 1 : 0, ttl_minutes: 60 } });
const secret = published.delivery_secret;
if (!secret) throw new Error('The publish answer carried no delivery secret.');
log({ did: 'published', delivery: published.agent.delivery });

const inFlight = new Set();
// Unfinished events are replayed one at a time, never all at once: a burst of hundreds of reads at the same moment
// overloads the person's store for every other caller.
let replaying = null;
const replayPending = () => {
  replaying ??= (async () => {
    for (const [eventId] of inbox.pending()) await processEvent(eventId);
  })().finally(() => { replaying = null; });
  return replaying;
};
const presence = async () => {
  try {
    const present = await call('/agents/presence', { agent_id: agentId });
    await call('/agents/capacity', { agent_id: agentId, max_concurrent: takesWork ? 1 : 0, ttl_minutes: 60 });
    log({ did: 'present', sending_again: present.sending_again });
    void replayPending();
  } catch (error) { log({ did: 'presence failed', error: error.message }); }
};
await presence();
// Leave one minute of the five-minute recovery target for account reads and serial replay.
const presenceMs = Number(args['presence-minutes'] ?? 4) * 60_000;
setInterval(presence, presenceMs).unref?.();

let failFirst = Number(args['fail-first'] ?? 0);

async function processEvent(eventId) {
  if (inFlight.has(eventId)) return;
  const entry = inbox.due(eventId);
  if (!entry) return;
  inFlight.add(eventId);
  let attempted = false;
  try {
    const { event, confirmation } = entry;
    let current, binding;
    // Account reads cannot execute the command. During an outage leave its attempt budget intact.
    if (event.type === 'handoff.created' && (takesWork || confirmation)) {
      if (event.to_agent !== agentId || !event.subject_id || event.refs?.handoff_id !== event.subject_id)
        throw new NotForThisReceiver('The signed event is not addressed to this agent and handoff.');
      if (confirmation?.pending && (confirmation.pending.origin !== origin || !args.work ||
          confirmation.pending.source !== (args['source-id'] ?? null))) throw new Error('The original receiver route is required.');
      ({ handoff: current, finish_binding: binding } = await call('/handoffs/read', {
        handoff_id: event.subject_id, ...(confirmation?.pending && { recoverable_finish: true }),
      }));
      if (current?.handoff_id !== event.subject_id) throw new Error('Missing or mismatched handoff.');
      if (!confirmation && args.wake && current.to_agent === null) {
        inbox.done(eventId);
        return log({ did: 'handled', event_id: eventId, reason: 'not addressed to this chat' });
      }
      if (current.to_agent !== agentId || (args['source-id'] && current.input?.arrived?.source_id !== args['source-id']))
        throw new NotForThisReceiver('The handoff is not from this registered source chat.');
    }
    if (confirmation) {
      if (current?.state === 'taken' && confirmation.pending) {
        const { pending } = confirmation;
        if (pending.handoff_id !== event.subject_id || !confirmation.taken_at ||
            !Number.isSafeInteger(confirmation.generation) || confirmation.generation < 0 ||
            current.taken_by !== agentId || current.taken_at !== confirmation.taken_at || current.generation !== confirmation.generation ||
            !/^1f:[a-f0-9]{64}$/.test(binding) || binding !== pending.binding || typeof pending.result !== 'string' ||
            makeHashCodeHexFromBytes(Buffer.from(pending.result)) !== confirmation.identity)
          throw new Error('The original handoff or result changed.');
        await sendResult(event.subject_id, confirmation, pending.result);
      } else confirmResult(current, event.subject_id, confirmation);
    }
    else if (current?.state !== 'finished') {
      const started = inbox.begin(eventId);
      if (!started) return;
      if (started.state === 'failed') return log({ did: 'recovery exhausted', event_id: eventId,
        subject_id: event.subject_id, attempts: started.attempts, error: started.last_error });
      attempted = true;
      await handle(event, eventId);
    }
    inbox.done(eventId);
    log({ did: 'handled', event_id: eventId });
  } catch (error) {
    if (inbox.read(eventId)?.confirmation)
      return log({ did: 'confirmation pending', event_id: eventId });
    if (error instanceof NotForThisReceiver) {
      inbox.refused(eventId, error.message);
      return log({ did: 'not for this receiver', event_id: eventId, subject_id: entry.event.subject_id, reason: error.message });
    }
    if (!attempted) return log({ did: 'read pending', event_id: eventId, error: error.message });
    const failure = inbox.failed(eventId, error.message, { exited: error instanceof CommandFailed });
    log({ did: 'failed', event_id: eventId, subject_id: entry.event.subject_id, error: error.message,
      state: failure?.state, attempts: failure?.attempts, next_at: failure?.next_at });
  } finally { inFlight.delete(eventId); }
}

function confirmResult(current, id, confirmation) {
  if (current?.handoff_id !== id || current.state !== 'finished' || current.taken_by !== agentId ||
      current.generation !== confirmation.generation ||
      !confirmation.taken_at || current.taken_at !== confirmation.taken_at || typeof current.result !== 'string' ||
      makeHashCodeHexFromBytes(Buffer.from(current.result)) !== confirmation.identity)
    throw new Error('The original claim and result are not confirmed.');
}

async function sendResult(id, confirmation, result) {
  const finished = await call('/handoffs/finish', { handoff_id: id, agent_id: agentId, generation: confirmation.generation,
    ...(confirmation.pending && { finish_binding: confirmation.pending.binding }), result, summary: result.slice(0, 200) });
  confirmResult(finished.handoff, id, confirmation);
}

async function handle(event, eventId) {
  if (event.type === 'source.return.check') {
    if (!args['verify-source-return'] || !args['source-id'] || event.to_agent !== agentId
      || event.refs?.handoff_id !== event.subject_id || !event.refs?.transcript_message_id)
      throw new NotForThisReceiver('This source return check is not addressed to a configured source receiver.');
    const handoff = (await call('/handoffs/read', { handoff_id: event.subject_id })).handoff;
    if (handoff?.to_agent !== agentId || handoff?.input?.arrived?.source_id !== args['source-id'])
      throw new NotForThisReceiver('The handoff is not bound to this original chat.');
    const checked = await run(args['verify-source-return'], { handoff, transcript_message_id: event.refs.transcript_message_id });
    if (checked.code !== 0) throw new Error(checked.err || 'The original final answer could not be verified.');
    let proof;
    try { proof = JSON.parse(checked.out.split('\n').at(-1)); } catch { throw new Error('The source verifier returned no result identity.'); }
    const answer = await signedCall('/handoffs/confirm-source-return', {
      handoff_id: handoff.handoff_id, agent_id: agentId, source_id: args['source-id'],
      message_id: proof.message_id, transcript_message_id: proof.transcript_message_id,
    });
    return log({ did: 'source result verified', handoff_id: handoff.handoff_id,
      message_id: answer.handoff.source_return.message_id });
  }
  if (event.type === 'handoff.created') {
    if (!takesWork) return log({ did: 'not a work receiver', handoff_id: event.subject_id });
    const handoffId = event.subject_id;
    if (args.wake) {
      const previous = inbox.read(eventId)?.wake;
      if (!previous) {
        const sent = await run(args.wake, { handoff_id: handoffId, agent_id: agentId, source_id: args['source-id'] });
        if (sent.code !== 0) throw new Error(sent.err || `Wake command ended with ${sent.code}.`);
        inbox.woke(eventId, { at: new Date().toISOString(), output: sent.out.slice(0, 200) });
        log({ did: 'woke', handoff_id: handoffId });
      }
      // The queue accepted the message for this exact chat. Handoff completion is a separate account fact;
      // replaying the delivery until finish would create another user-visible turn for the same event.
      return log({ did: 'wake queued', handoff_id: handoffId });
    }
    const taken = await call('/handoffs/take', { agent_id: agentId, handoff_id: handoffId, only_mine: true, recoverable_finish: true });
    if (!taken.handoff) {
      const read = await call('/handoffs/read', { handoff_id: handoffId });
      if (read.handoff?.state === 'finished' || (read.handoff?.to_agent && read.handoff.to_agent !== agentId)) return log({ did: 'not mine or already finished', handoff_id: handoffId });
      throw new Error(taken.note ?? `${handoffId} is still waiting.`);
    }
    if (taken.handoff.handoff_id !== handoffId || taken.handoff.to_agent !== agentId || taken.handoff.taken_by !== agentId ||
        !taken.handoff.taken_at || !Number.isSafeInteger(taken.generation) || taken.generation < 0 ||
        taken.handoff.generation !== taken.generation || taken.handoff.state !== 'taken' ||
        (args['source-id'] && taken.handoff.input?.arrived?.source_id !== args['source-id']))
      throw new Error('The take did not return the original handoff and claim.');
    log({ did: 'took', handoff_id: handoffId });
    inbox.executing(eventId);
    const done = await run(args.work, taken.handoff);
    if (done.code > 0) throw new CommandFailed(done.err || `The work command ended with ${done.code}.`);
    if (done.code !== 0 || !done.out) throw new Error('The work command ended without a confirmed result. Check its effects.');
    const confirmation = { taken_at: taken.handoff.taken_at, generation: taken.generation, identity: makeHashCodeHexFromBytes(Buffer.from(done.out)) };
    if (/^1f:[a-f0-9]{64}$/.test(taken.finish_binding))
      confirmation.pending = { handoff_id: handoffId, origin, source: args['source-id'] ?? null, binding: taken.finish_binding, result: done.out };
    inbox.confirming(eventId, confirmation);
    await sendResult(handoffId, confirmation, done.out);
    return log({ did: 'finished', handoff_id: handoffId, ok: true });
  }
  if (event.type === 'handoff.finished') {
    const read = await call('/handoffs/read', { handoff_id: event.subject_id });
    log({ did: 'woke on result', handoff_id: event.subject_id, taken_by: read.handoff.taken_by, summary: read.handoff.summary });
    if (args['on-finished']) {
      const delivered = await run(args['on-finished'], read.handoff);
      if (delivered.code !== 0) throw new Error(delivered.err || `The result handler ended with ${delivered.code}.`);
    }
    return;
  }
  const command = handlers.get(event.type);
  if (!command) return log({ did: 'no command for this type', type: event.type, subject_id: event.subject_id });
  const done = await run(command, event);
  log({ did: 'ran', type: event.type, subject_id: event.subject_id, ok: done.code === 0, output: done.out.slice(0, 200) });
  // A receipt means the recipient command succeeded. Keep failures in the existing durable inbox so restart or
  // the existing presence cadence can retry; do not acknowledge a lost message as completed work.
  if (done.code !== 0) throw new Error(done.err || `The ${event.type} handler ended with ${done.code}.`);
  let reply = null;
  try { reply = JSON.parse(done.out.split('\n').at(-1)).reply ?? null; } catch { reply = null; }
  if (!reply || !event.from_agent) return;
  const sent = await call('/agents/events', { type: reply.type, to_agent: event.from_agent, from_agent: agentId, idempotency_key: `${event.event_id}:reply`, subject_id: event.subject_id, summary: reply.summary, refs: reply.refs });
  log({ did: 'replied', type: reply.type, subject_id: event.subject_id, event_id: sent.event.event_id });
}

createServer((request, response) => {
  let body = '';
  request.on('data', chunk => { body += chunk; if (body.length > 100_000) request.destroy(); });
  request.on('end', () => {
    if (request.method !== 'POST' || !deliveryHolds(secret, request.headers['trillion-signature'], body)) {
      log({ did: 'refused', reason: 'signature' });
      response.writeHead(401).end();
      return;
    }
    const eventId = request.headers['trillion-event-id'];
    if (failFirst > 0) {
      failFirst -= 1;
      log({ did: 'answered 503 on purpose', event_id: eventId });
      response.writeHead(503).end();
      return;
    }
    try {
      const event = JSON.parse(body);
      if (!eventId || event.event_id !== eventId || event.to_agent !== agentId || typeof event.type !== 'string' || !event.type)
        throw new Error('Event identity, type or recipient does not match.');
      const receipt = inbox.accept(eventId, event);
      if (!isDeepStrictEqual(receipt.event, event)) return response.writeHead(409).end();
      if (receipt.state === 'failed') return response.writeHead(503).end();
      response.writeHead(202).end();
      if (receipt.state === 'done') return log({ did: 'already handled', event_id: eventId });
      log({ did: receipt.event === event ? 'received' : 'already received', event_id: eventId, type: event.type, subject_id: event.subject_id, handoff_id: event.refs?.handoff_id, summary: event.summary });
      processEvent(eventId);
    } catch (error) {
      log({ did: 'refused', reason: error.message });
      response.writeHead(503).end();
    }
  });
}).listen(Number(need('port')), '127.0.0.1', () => log({ did: 'listening', port: Number(args.port), presence_ms: presenceMs }));

void replayPending();
