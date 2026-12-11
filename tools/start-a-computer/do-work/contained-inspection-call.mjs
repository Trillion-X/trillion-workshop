// Read-only inspection uses the native named-call route and its existing
// absolute session deadline. Effectful apply continues through ordinary runs.
// The existing records-door callOnce seam is explicitly one attempt: no busy,
// ambiguous-outcome or transport retry, and no second request for byte pages.
import { isDeepStrictEqual } from 'node:util';

const MAX_SESSION_MS = 12 * 60 * 1000;
const SESSION_ID = /^[a-zA-Z0-9_-]{16,96}$/;
const START_FIELDS = {
  inspect: ['session_id', 'session_deadline_ms', 'source_bundle', 'source_identity', 'renderer_commit', 'baseline_commit',
    'host', 'ssh_credential_name', 'credential_name', 'computer', 'holder_nonce', 'before_identity', 'after_identity', 'request_identity', 'snapshots'],
  probe: ['session_id', 'session_deadline_ms', 'source_bundle', 'source_identity', 'renderer_commit', 'baseline_commit', 'urls', 'expected_resource'],
};
const NATIVE_CALLS = {
  inspect: { tool: 'tool:run-a-held-engine-phase', name: 'held-engine-phase' },
  probe: { tool: 'tool:measure-an-engine-apply', name: 'engine-probe-phase' },
};
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sameFields = (value, fields) => object(value) && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));

function refused(phase, classification) {
  // Never copy transport messages, MCP text, URLs, snapshots or credential data
  // into the refusal. The fixed phase and closed error class remain observable.
  const error = new Error(`Read-only ${phase} did not finish (${classification}); no retry was made.`);
  error.name = 'InspectionCallError'; error.safeMessage = error.message;
  error.code = classification; error.phase = phase;
  return error;
}

function transportClass(error) {
  if (error?.name === 'AbortError') return 'transport_aborted';
  if (error?.name === 'TimeoutError' || ['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ETIMEDOUT'].includes(error?.cause?.code)) return 'transport_timeout';
  if (error?.code === 'capability_gone') return 'native_capability_closed';
  if (error?.code === 'current_workspace_rights_refused') return 'native_authority_refused';
  if (['invalid_answer', 'no_answer'].includes(error?.code)) return 'native_answer_invalid';
  if (error?.code === 'transport_unavailable' || error instanceof TypeError) return 'transport_unavailable';
  if (error?.outcome === 'unknown') return 'native_outcome_unknown';
  return 'native_call_failed';
}

function phaseResult(reply, expectedTool, phase) {
  if (!object(reply) || reply.tool !== expectedTool) throw refused(phase, 'native_envelope_invalid');
  if (Object.hasOwn(reply, 'error') || (Object.hasOwn(reply, 'exit_code') && reply.exit_code !== 0)) throw refused(phase, 'native_call_refused');
  const result = reply.result;
  if (!object(result) || (Object.hasOwn(result, 'isError') && typeof result.isError !== 'boolean')) throw refused(phase, 'mcp_envelope_invalid');
  if (result.isError) throw refused(phase, 'mcp_phase_refused');
  if (!object(result.structuredContent)) throw refused(phase, 'mcp_structured_result_missing');
  return result.structuredContent;
}

/** The supplied bearer is opened once by the inspection-only CLI branch.
 * callOnce is the existing exported records-door transport; false,false below
 * explicitly disables its transport and busy/unknown retry paths. */
export function createInspectionCaller({ callOnce, toolsResource = '@tools' }, { now = Date.now } = {}) {
  if (typeof callOnce !== 'function' || typeof toolsResource !== 'string' || !toolsResource) throw refused('session', 'native_door_missing');
  const sessions = new Map();
  return async (kind, start, input, key) => {
    const native = Object.hasOwn(NATIVE_CALLS, kind) ? NATIVE_CALLS[kind] : null;
    const phase = kind === 'inspect' ? 'held-engine-phase/inspect' : kind === 'probe' && ['start', 'stop'].includes(input?.phase) ? `engine-probe-phase/${input.phase}` : 'session';
    if (!native || !sameFields(start, START_FIELDS[kind])) throw refused(phase, 'startup_fields_invalid');
    const deadline = start.session_deadline_ms;
    const at = now();
    if (!SESSION_ID.test(start.session_id ?? '') || !Number.isSafeInteger(deadline) || deadline <= at || deadline - at > MAX_SESSION_MS) throw refused(phase, 'session_deadline_invalid');
    const allowed = [...START_FIELDS[kind], 'phase', 'call_id', ...(kind === 'inspect' ? ['request'] : [])];
    if (!sameFields(input, allowed) || START_FIELDS[kind].some(field => !isDeepStrictEqual(input[field], start[field]))) throw refused(phase, 'startup_identity_changed');
    const callId = kind === 'inspect' ? 'inspect-1' : input.phase;
    const validPhase = kind === 'inspect' ? input.phase === 'inspect' : ['start', 'stop'].includes(input.phase) && start.session_id.endsWith('-probe');
    const expectedKey = kind === 'inspect' ? `${start.session_id}:inspect-1` : `${start.session_id.slice(0, -6)}:probe:${input.phase}`;
    if (!validPhase || input.call_id !== callId || key !== expectedKey) throw refused(phase, 'read_only_phase_invalid');
    let remembered = sessions.get(kind);
    if (remembered && !isDeepStrictEqual(remembered.start, start)) throw refused(phase, 'startup_identity_changed');
    if (kind === 'probe' && input.phase === 'stop' && !remembered?.started) throw refused(phase, 'probe_start_unconfirmed');
    if (remembered?.sent.has(input.phase)) throw refused(phase, 'phase_already_attempted');
    if (!remembered) { remembered = { start: structuredClone(start), sent: new Set(), started: false }; sessions.set(kind, remembered); }
    remembered.sent.add(input.phase);
    const request = { tool: native.tool, input: structuredClone(remembered.start), until: deadline,
      call: { name: native.name, arguments: structuredClone(input) } };
    let reply;
    try { reply = await callOnce('tools:run', request, key, toolsResource, false, false); }
    catch (error) { throw refused(phase, transportClass(error)); }
    const value = phaseResult(reply, native.tool, phase);
    if (kind === 'probe' && input.phase === 'start') remembered.started = value.started === true
      && value.session_id === start.session_id && value.source_identity === start.source_identity;
    return value;
  };
}
