// Bounded MCP session protocol for this owner's two fixed helpers. No command or
// native caller context is accepted from input. A replay is the same result;
// a reused phase key with different arguments is refused.
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { refuse, object } from './contained-source.mjs';

export const SESSION_MS = 12 * 60 * 1000;
export const SESSION_ID = /^[a-zA-Z0-9_-]{16,96}$/;
export function checkSession(input, now = Date.now()) {
  if (!SESSION_ID.test(input.session_id ?? '')) throw refuse('session_id must identify one bounded deployment run.');
  if (!Number.isSafeInteger(input.session_deadline_ms) || input.session_deadline_ms <= now || input.session_deadline_ms - now > SESSION_MS) throw refuse('The immutable session deadline is expired or outside the owner’s time bound.');
}

export function boundCall(start, input, fields) {
  checkSession(input);
  for (const field of fields) if (!isDeepStrictEqual(input[field], start[field])) throw refuse(`The session cannot change ${field}; read back the earlier run before another apply.`);
}

export function rememberedCalls(call) {
  const remembered = new Map();
  return async input => {
    if (typeof input.call_id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,96}$/.test(input.call_id)) throw refuse('A fixed phase needs its stable call_id.');
    if (remembered.size >= 16 && !remembered.has(input.call_id)) throw refuse('The bounded session has no more phase calls.');
    const prior = remembered.get(input.call_id);
    if (prior) {
      if (!isDeepStrictEqual(prior.input, input)) throw refuse('The phase call_id was already used for other arguments.');
      return prior.answer;
    }
    // Keep rejections too. An uncertain command is never replayed in this process.
    const answer = Promise.resolve().then(() => call(input));
    remembered.set(input.call_id, { input: structuredClone(input), answer });
    return answer;
  };
}

export async function serveSession({ name, call, close = async () => {}, contract, input = process.stdin, output = process.stdout, milliseconds = SESSION_MS }) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  let stopped = false, ending, chain = Promise.resolve();
  const end = () => {
    if (ending) return ending;
    stopped = true;
    // Assign before closing, because readline's close event is synchronous.
    ending = Promise.resolve().then(close);
    lines.close(); input.pause();
    return ending;
  };
  const timer = setTimeout(() => { void end().finally(() => { if (input === process.stdin) process.exit(0); }); }, milliseconds);
  const send = message => output.write(`${JSON.stringify(message)}\n`);
  lines.on('line', line => {
    chain = chain.then(async () => {
      if (line.length > 2 * 1024 * 1024) throw refuse('The bounded session request is too large.');
      let request; try { request = JSON.parse(line); } catch { return; }
      // A direct contract read makes the same program inspectable without MCP or
      // mounted credentials; real phases always arrive as native tools/call.
      if (request?.operation === 'contract' && request.jsonrpc === undefined) { send(contract); return; }
      if (!object(request) || request.jsonrpc !== '2.0' || !Object.hasOwn(request, 'id')) return;
      try {
        let result;
        if (request.method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name, version: '1.0.0' } };
        else if (request.method === 'ping') result = {};
        else if (request.method === 'tools/list') result = { tools: [{ name, description: contract.job, inputSchema: { type: 'object' } }] };
        else if (request.method === 'tools/call' && request.params?.name === name) {
          if (stopped) throw refuse('The session deadline has passed; the prior apply needs readback.');
          const value = await call(request.params.arguments ?? {});
          result = { structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }] };
        } else throw refuse('This session accepts only its fixed owner call.');
        send({ jsonrpc: '2.0', id: request.id, result });
      } catch (error) {
        send({ jsonrpc: '2.0', id: request.id, result: { isError: true, content: [{ type: 'text', text: error.safeMessage ?? 'The bounded owner phase was refused or did not finish; read back before another apply.' }] } });
      }
    }).catch(() => end());
  });
  await new Promise(resolve => lines.once('close', () => { void end(); resolve(); }));
  await end(); await chain; clearTimeout(timer);
}
