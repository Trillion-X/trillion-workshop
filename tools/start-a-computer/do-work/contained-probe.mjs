// Public observation stays in a no-secret bounded session. The canonical probe
// owns its actual samples and final totals; a replacement session cannot stop it.
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startApplyProbe } from './apply-a-computer-row.mjs';
import { openSource, onlyKeys, refuse } from './contained-source.mjs';
import { boundCall, rememberedCalls, serveSession, SESSION_MS } from './contained-session.mjs';

export const PROBE_CONTRACT = { contract: true, job: 'Measure the public engine response while its owner applies one release.',
  phases: ['start', 'stop'], keeps_credentials: false, maximum_session_ms: SESSION_MS };
export const PROBE_START_FIELDS = ['session_id', 'session_deadline_ms', 'source_bundle', 'source_identity', 'renderer_commit', 'baseline_commit', 'urls', 'expected_resource'];
export function checkedProbe(input) {
  if (!Array.isArray(input.urls) || input.urls.length !== 1) throw refuse('The scoped probe measures exactly one public engine URL.');
  const url = URL.parse(input.urls[0]), expected = URL.parse(input.expected_resource);
  if (!url || !expected || url.protocol !== 'https:' || expected.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      expected.username || expected.password || expected.search || expected.hash || url.origin !== expected.origin ||
      url.pathname !== '/.well-known/oauth-protected-resource' || expected.pathname !== '/mcp') throw refuse('The probe must read the engine’s public protected-resource metadata.');
  if (!url.hostname.includes('.') || ['localhost', 'local', 'internal'].some(name => url.hostname === name || url.hostname.endsWith(`.${name}`))) throw refuse('The probe requires a public HTTPS host.');
  return input;
}

export function createProbe(start, { loadSource = openSource, beginProbe = startApplyProbe, dependencies, now = Date.now } = {}) {
  const normalized = { ...start, source_bundle: start.source_identity };
  let probe, starting, finished = false, closing = false;
  const call = rememberedCalls(async input => {
    onlyKeys(input, [...PROBE_START_FIELDS, 'phase', 'call_id', 'operation'], 'Probe phase');
    boundCall(normalized, input, PROBE_START_FIELDS); checkedProbe(input);
    if (now() >= start.session_deadline_ms || finished || closing) throw refuse('This observation ended; a new process cannot report its samples.');
    if (input.phase === 'stop') {
      if (!probe) throw refuse('This process did not start the observation; its earlier outcome needs readback.');
      finished = true; return probe.stop();
    }
    if (input.phase !== 'start' || probe) throw refuse('Start exactly one observation, then stop that same session.');
    const source = await loadSource(start, { ...(dependencies && { dependencies }) }), tree = join(source.folder, 'renderer');
    await source.archive(start.renderer_commit, tree);
    if (closing || now() >= start.session_deadline_ms) throw refuse('The observation ended while its source was being prepared.');
    // This internal metadata owner has a fixed observation policy; callers
    // cannot add pacing fields to the immutable native session contract.
    starting = beginProbe({ tree, urls: input.urls, expectedResource: input.expected_resource,
      everyMs: 50, maxInFlight: 3, log: join(source.folder, 'probe.jsonl'), deadlineMs: 12000 });
    probe = await starting;
    if (closing) { if (!finished) { finished = true; await probe.stop().catch(() => {}); } throw refuse('The observation was cancelled during startup.'); }
    return { started: true, session_id: input.session_id, source_identity: start.source_identity, renderer_commit: start.renderer_commit };
  });
  return { call: input => input.operation === 'contract' ? PROBE_CONTRACT : call(input), close: async () => {
    closing = true;
    if (starting && !probe) await starting.then(value => { probe = value; }).catch(() => {});
    if (probe && !finished) { finished = true; await probe.stop().catch(() => {}); }
  } };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const start = JSON.parse(process.argv[2] ?? '{}');
    const { call, close } = createProbe(start);
    await serveSession({ name: 'engine-probe-phase', call, close, contract: PROBE_CONTRACT,
      milliseconds: start.operation === 'contract' ? SESSION_MS : Math.max(1, Math.min(SESSION_MS, start.session_deadline_ms - Date.now())) });
  } catch { process.stderr.write('The bounded public probe could not start.\n'); process.exitCode = 2; }
}
