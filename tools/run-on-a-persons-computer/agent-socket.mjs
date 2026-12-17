// tools/run-on-a-persons-computer/agent-socket.mjs
//
// Purpose
//   Reach the person's account through the engine on this computer, over its agent socket, as this computer's local agent:
//   one `POST /call` per call ({ address, method, request_key, input }), the same road the Mac app's own calls take
//   (the app's MacAccountRequest.swift). No key is held or sent: the engine admits the caller by its OS user and code
//   signature (the engine's native_entry/agents.rs) and puts the local agent's credential on the call itself, so the caller
//   reaches only the local agent row's scopes.
//
// Non-negotiable invariants
//   1. The socket and the door's host come from the program that started this one (ENGINE_AGENT_SOCKET,
//      ENGINE_AGENT_HOST, which the Mac app writes from its own local_agent route); with either missing there is no
//      road, never a fallback to a key or to the internet.
//   2. No Authorization header is ever sent; the engine replaces any.
//   3. A call answers its parsed body on 200 and throws an error carrying the status and the engine's own words otherwise.
//   4. filesOver(call) has the shape of keep-drive-files.mjs toolCaller (name, args) -> result, so every caller of a
//      tool:your-files call (find_file, write_file, record_file_results, delete_file) takes this road unchanged.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';

/** The road named by the environment, or null when the starting program named none. */
export function agentSocketOf(env = process.env) {
  const socket = env.ENGINE_AGENT_SOCKET, host = env.ENGINE_AGENT_HOST;
  return socket && host && socket.startsWith('/') && /^[A-Za-z0-9.-]{1,253}$/.test(host) ? { socket, host } : null;
}

/** One call over the agent socket: call(address, method, input?, requestKey?) -> the engine's answer body. */
export function agentSocketCall({ socket, host }, { timeoutMs = 120_000, mostBytes = 16 * 1024 * 1024 } = {}) {
  return (address, method, input = undefined, requestKey = randomUUID()) => new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(input === undefined ? { address, method, request_key: requestKey } : { address, method, request_key: requestKey, input }));
    const sent = request({ socketPath: socket, path: '/call', method: 'POST', timeout: timeoutMs,
      headers: { host, 'content-type': 'application/json', accept: 'application/json', 'content-length': body.length } }, answer => {
      const parts = []; let size = 0;
      answer.on('data', part => { size += part.length; if (size > mostBytes) { answer.destroy(new Error(`the engine answered more than ${mostBytes} bytes`)); return; } parts.push(part); });
      answer.on('error', reject);
      answer.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        let parsed = null; try { parsed = JSON.parse(text); } catch {}
        if (answer.statusCode === 200 && parsed !== null) return resolve(parsed);
        const words = parsed?.error?.message ?? parsed?.error ?? parsed?.said ?? text;
        const error = new Error(`the engine refused ${method} with ${answer.statusCode}: ${String(typeof words === 'string' ? words : JSON.stringify(words)).slice(0, 500)}`);
        error.status = answer.statusCode;
        reject(error);
      });
    });
    sent.on('timeout', () => sent.destroy(new Error(`the engine did not answer ${method} within ${timeoutMs} ms`)));
    sent.on('error', reject);
    sent.end(body);
  });
}

/** The answer of a `tools:run` envelope: the tool's own result, or its own words thrown. */
const resultOf = (envelope, what) => {
  if (envelope?.exit_code !== undefined && envelope.exit_code !== 0) throw new Error(envelope?.error ?? envelope?.said ?? `${what} ended with ${envelope.exit_code}`);
  return envelope?.result ?? envelope;
};

/** A tool's run over the socket (`tools:run` at `@tools`). */
export const runToolOver = call => async (tool, input, requestKey) => resultOf(await call('@tools', 'tools:run', { tool, input }, requestKey), tool);

/** The person's files calls (tool:your-files) in toolCaller's shape: (name, args) -> its structured result. A call the
 *  files owner refused (an MCP result with isError) throws its code, as toolCaller throws a refused tools/call. */
export const filesOver = (call, tool = 'tool:your-files') => async (name, args) => {
  const result = resultOf(await call('@tools', 'tools:run', { tool, call: { name, arguments: args } }), name);
  if (result?.isError) {
    const error = new Error(`${name} was refused: ${result.structuredContent?.code ?? result.content?.[0]?.text ?? 'no code'}`);
    error.code = result.structuredContent?.code;
    throw error;
  }
  return result?.structuredContent ?? result;
};

/** Which account the engine acts for on this socket (`account:identify`). */
export const accountOver = async call => (await call('@account', 'account:identify'))?.account_id ?? null;
