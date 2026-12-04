// tools/analyze-a-learners-swing/do-work/run.mjs
//
// The container process the rows run: `node run.mjs <operation>`, the request as JSON on stdin. It opens the four held
// connections on the descriptors CONNECTIONS fixes (each row mounts them under the names given there), reads the school's
// settings from the access database's coach_settings row (the coach's own `settingsOf`), applies the statement time limit those
// settings give, answers the operation as one line of JSON on stdout, and on a refusal or a failure writes plain words to stderr
// and exits 1. A connection string, its password and the run's files right are taken out of every message before it is written.
//
// The measure step also gets the run's files right on descriptor 3 (the row's `stored` list: find and read spans, write its
// pose track), read by workflows/read-data/host-actions.mjs; its Files spans are read by live-namespace's `capabilityReader`.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { text } from 'node:stream/consumers';
import pg from 'pg';
import { throughProxy } from '../../run-sql-in-my-database/do-work/through-the-run-proxy.mjs';
import { CoachRefusal, settingsOf } from '../../coach-a-learner-from-the-courses-they-hold/do-work/coach.mjs';
import { capabilityReader } from '../../live-namespace/do-work/files-stream.mjs';
import { openHostActions } from '../../workflows/read-data/host-actions.mjs';
import { MeasureRefusal, measureASwing, probeAnUpload } from './measure.mjs';
import { askForMySwingAnalysis, checkAnUploadedSwing, linkLessonsToMyDifferences, measureAnAskedSwing } from './swing.mjs';

// The access database's table of the school's coach settings (one row, id 'coach').
const SETTINGS_TABLE = 'coach_settings';
// The connections a run holds: the descriptor each is read from and the vault name the rows mount it under.
export const CONNECTIONS = {
  sign_ins: { fd: 4, held_name: 'coach-sign-ins-connection' },
  runs: { fd: 5, held_name: 'coach-access-connection' },
  content: { fd: 6, held_name: 'coach-lessons-connection' },
  privateInputs: { fd: 7, held_name: 'coach-swing-analyses-connection' },
};
// The descriptor of the run's files right (call-rights.json `stored_fd`).
const FILES_RIGHT_FD = 3;
// The movement tool's programs and the Python packages they import, where the rows place them (`files.package_files`, each
// tool folder beside this one, the packages in python-packages beside them), found from this file's own place.
const beside = path => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const PLACES = {
  limiter: fileURLToPath(new URL('./stage-limits.py', import.meta.url)),
  pose: beside('track-and-compare-movement/do-work/process-scripts/perception/pose_estimate_onnx.py'),
  strokes: beside('track-and-compare-movement/do-work/find_strokes.py'),
  analyze: beside('track-and-compare-movement/do-work/analyze_a_swing.py'),
  probe: fileURLToPath(new URL('./probe-a-stream.py', import.meta.url)),
};
const PYTHON_PACKAGES = beside('python-packages');

const operation = process.argv[2];
const secrets = [];
const clients = {};

function heldConnection(fd) {
  let connection;
  try {
    connection = readFileSync(fd, 'utf8').trim();
  } catch {
    throw new CoachRefusal('The school database connection is not held for this run.');
  }
  secrets.push(connection);
  try { secrets.push(decodeURIComponent(new URL(connection).password)); } catch { /* not a URL: the text alone is taken out */ }
  return connection;
}

function sayWithout(error) {
  const plain = error instanceof CoachRefusal || error instanceof MeasureRefusal;
  const message = plain ? error.message : `The swing analysis could not answer: ${error?.message ?? error}`;
  return secrets.filter(Boolean).reduce((said, secret) => said.split(secret).join('[held]'), message);
}

/** This run's Files road (its files right on descriptor 3) and the environment the movement programs run in. */
function filesHere() {
  const host = openHostActions({ descriptor: FILES_RIGHT_FD });
  const route = JSON.parse(readFileSync(FILES_RIGHT_FD, 'utf8'));
  secrets.push(route.capability);
  return { host, read: capabilityReader(route), env: { ...process.env, PYTHONPATH: PYTHON_PACKAGES, MATCH_ONNX_CPU_ONLY: '1' } };
}

/** The measure step's measurement, bound to this run's Files right and the movement tool's placed programs. */
function measureHere(settings) {
  const { host, read, env } = filesHere();
  const day = new Date().toISOString().slice(0, 10);
  const keep = async (name, bytes) => {
    const kept = await host.writeLarge(`/${day}/${name}`, { size: bytes.length, readAt: async (at, length) => bytes.subarray(at, at + length) },
      { mediaType: 'application/json' });
    return kept?.identity ?? null;
  };
  return admitted => measureASwing(admitted, { read, keep, settings: settings.swing_analysis, places: PLACES, env });
}

/** The upload step's probe, bound the same way. */
function probeHere(settings) {
  const { read, env } = filesHere();
  return identity => probeAnUpload(identity, { read, settings: settings.swing_analysis, places: PLACES, env });
}

const OPERATIONS = {
  askForMySwingAnalysis: (request, dbs, settings) => askForMySwingAnalysis(request, dbs, settings),
  measureAnAskedSwing: (request, dbs, settings) => measureAnAskedSwing(request, dbs, settings, measureHere(settings)),
  linkLessonsToMyDifferences: (request, dbs, settings) => linkLessonsToMyDifferences(request, dbs, settings),
  checkAnUploadedSwing: (request, dbs, settings) => checkAnUploadedSwing(request, dbs, settings, probeHere(settings)),
};

try {
  if (!Object.hasOwn(OPERATIONS, operation)) throw new Error(`there is no operation ${operation}`);
  const request = JSON.parse((await text(process.stdin)) || '{}');
  const proxy = process.env.HTTPS_PROXY;
  for (const [name, { fd }] of Object.entries(CONNECTIONS)) {
    const client = new pg.Client({ connectionString: heldConnection(fd), ...(proxy ? { stream: throughProxy(proxy) } : {}) });
    clients[name] = client;
    await client.connect();
  }
  const dbs = Object.fromEntries(Object.entries(clients).map(([name, client]) => [name, { query: async (sql, params) => (await client.query(sql, params)).rows }]));
  const settings = await settingsOf(dbs.runs, SETTINGS_TABLE);
  for (const client of Object.values(clients)) await client.query("select set_config('statement_timeout', $1, false)", [String(settings.statement_timeout_ms)]);
  console.log(JSON.stringify(await OPERATIONS[operation](request, dbs, settings)));
} catch (error) {
  console.error(sayWithout(error));
  process.exitCode = 1;
} finally {
  await Promise.all(Object.values(clients).map(client => client.end().catch(() => {})));
}
