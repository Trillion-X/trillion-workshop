// tools/run-experiments/do-work/keep-tests.mjs
//
// tool:keep-tests, the one writer of a pursuit's tests as rows: each selection surface (the part of a page that changes,
// its candidate versions and the decider it names) in selection_surfaces, and each decider (the rule that picks, as data)
// in deciders, in the pursuit's own database.
//
// PURPOSE
//   A test lived nowhere: a price or name in question was kept as a column on the offer (label_choices) and no visitor
//   was ever shown more than one version. Here a test is two kinds of rows the run-experiments tools already read:
//   tool:choose-what-a-visitor-sees takes a surface and its decider, tool:read-experiment-results reads by the surface's
//   address. Candidates are open records: material_ref names what the version is (an offer row, a variant offer row, a
//   page's words), and any other field is the candidate's own.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Every surface and decider is checked by the readers' own validators (validateCandidateSet, validateDecider with
//      the built-in ops) before anything is written; one bad record refuses the whole write with every problem listed.
//   2. One transaction: the tables, the writer's name (tests.writer), every upsert, and a check that each surface names
//      a decider that exists, commit together or not at all. The tables then refuse every other writer.
//   3. A changed surface keeps its address; the caller gives a new epoch when it must not reuse earlier assignments.
//   4. Nothing here names a page, an offer, a price or a pursuit: those are the rows' own DATA.
//
// SQL goes as tool:run-sql-in-my-database's own request to the SQL reader this computer names in its run-sql settings
// (local_reader, one request per line); the held connection never appears here.
import { spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { validateCandidateSet } from '../read-data/candidate-set-schema.ts';
import { validateDecider } from '../read-data/decider-schema.ts';
import { builtinOps } from '../read-data/score-candidates.ts';

export const WRITER = 'tool:keep-tests';
export const WRITER_SETTING = 'tests.writer';

export class KeepTestsError extends Error {}

const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** The statements that make both tables when missing, the one-writer guard on each, and the reference check. */
export function testTableStatements() {
  return [
    `CREATE TABLE IF NOT EXISTS deciders (decider_id text PRIMARY KEY, label text, score jsonb NOT NULL, accepts_trust jsonb NOT NULL DEFAULT '[]'::jsonb, record jsonb NOT NULL, made_at timestamptz NOT NULL DEFAULT now(), changed_at timestamptz NOT NULL DEFAULT now())`,
    `CREATE TABLE IF NOT EXISTS selection_surfaces (address text PRIMARY KEY, label text, decider_program_ref text NOT NULL, tie_rule_ref text, candidates jsonb NOT NULL DEFAULT '[]'::jsonb, epoch text, record jsonb NOT NULL, made_at timestamptz NOT NULL DEFAULT now(), changed_at timestamptz NOT NULL DEFAULT now())`,
    `CREATE OR REPLACE FUNCTION tests_one_writer() RETURNS trigger LANGUAGE plpgsql AS $guard$
DECLARE who text := coalesce(current_setting('${WRITER_SETTING}', true), '');
BEGIN
  IF who IS DISTINCT FROM '${WRITER}' THEN
    RAISE EXCEPTION '% rows are written only by ${WRITER} (writer given: %)', TG_TABLE_NAME, nullif(who, '')
      USING HINT = 'Run ${WRITER} with the surfaces and deciders to keep.';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $guard$`,
    'CREATE OR REPLACE TRIGGER "0_one_writer" BEFORE INSERT OR UPDATE OR DELETE ON deciders FOR EACH ROW EXECUTE FUNCTION tests_one_writer()',
    'CREATE OR REPLACE TRIGGER "0_one_writer" BEFORE INSERT OR UPDATE OR DELETE ON selection_surfaces FOR EACH ROW EXECUTE FUNCTION tests_one_writer()',
    `CREATE OR REPLACE FUNCTION tests_name_their_deciders() RETURNS boolean LANGUAGE plpgsql AS $refs$
DECLARE missing text;
BEGIN
  SELECT string_agg(s.address || ' names ' || s.decider_program_ref, '; ') INTO missing
    FROM selection_surfaces s LEFT JOIN deciders d ON d.decider_id = s.decider_program_ref WHERE d.decider_id IS NULL;
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'A surface names a decider that is not kept: %', missing; END IF;
  RETURN true;
END $refs$`,
  ];
}

/** Every problem with the surfaces and deciders, as sentences; empty when each validates. */
export function testProblems({ surfaces = [], deciders = [] }) {
  if (!Array.isArray(surfaces) || !Array.isArray(deciders)) return ['surfaces and deciders are lists of records.'];
  const ops = new Set(Object.keys(builtinOps));
  const problems = [];
  surfaces.forEach((surface, index) => {
    for (const error of validateCandidateSet(surface).errors) problems.push(`surface ${surface?.address ?? index}: ${error}`);
  });
  deciders.forEach((decider, index) => {
    for (const error of validateDecider(decider, ops).errors) problems.push(`decider ${decider?.decider_id ?? index}: ${error}`);
  });
  const addresses = surfaces.map(surface => surface?.address);
  if (new Set(addresses).size !== addresses.length) problems.push('Two surfaces share one address.');
  return problems;
}

/** The request that keeps the surfaces and deciders in one committed transaction, and what it keeps. */
export function keepTestsRequest(input) {
  const asked = isRecord(input) ? input : {};
  const named = ['database', 'credential_name'].filter(key => typeof asked[key] === 'string' && asked[key].trim());
  if (named.length !== 1) throw new KeepTestsError('Give exactly one of database (the pursuit database by its own name) and credential_name.');
  const surfaces = asked.surfaces ?? [];
  const deciders = asked.deciders ?? [];
  const problems = testProblems({ surfaces, deciders });
  if (problems.length) throw new KeepTestsError(`Nothing was kept: ${problems.join(' ')}`);
  if (!surfaces.length && !deciders.length) throw new KeepTestsError('Give surfaces or deciders: the test rows to keep.');
  const statements = [
    ...testTableStatements().map(sql => ({ sql })),
    { sql: 'SELECT set_config($1, $2, true)', params: [WRITER_SETTING, WRITER] },
    ...deciders.map(decider => ({
      sql: 'INSERT INTO deciders (decider_id, label, score, accepts_trust, record) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb) ON CONFLICT (decider_id) DO UPDATE SET label = EXCLUDED.label, score = EXCLUDED.score, accepts_trust = EXCLUDED.accepts_trust, record = EXCLUDED.record, changed_at = now() RETURNING decider_id',
      params: [decider.decider_id, decider.label ?? null, JSON.stringify(decider.score), JSON.stringify(decider.accepts_trust ?? []), JSON.stringify(decider)],
    })),
    ...surfaces.map(surface => ({
      sql: 'INSERT INTO selection_surfaces (address, label, decider_program_ref, tie_rule_ref, candidates, epoch, record) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb) ON CONFLICT (address) DO UPDATE SET label = EXCLUDED.label, decider_program_ref = EXCLUDED.decider_program_ref, tie_rule_ref = EXCLUDED.tie_rule_ref, candidates = EXCLUDED.candidates, epoch = EXCLUDED.epoch, record = EXCLUDED.record, changed_at = now() RETURNING address',
      params: [surface.address, surface.label ?? null, surface.decider_program_ref, surface.tie_rule_ref ?? null, JSON.stringify(surface.candidates), surface.epoch ?? null, JSON.stringify(surface)],
    })),
    { sql: 'SELECT tests_name_their_deciders()' },
  ];
  return {
    request: { [named[0]]: asked[named[0]].trim(), statements, then: 'commit' },
    kept: { deciders: deciders.map(decider => decider.decider_id), surfaces: surfaces.map(surface => surface.address) },
  };
}

/** Keep the surfaces and deciders. `ask(request)` answers tool:run-sql-in-my-database's request with { result } or { error }. */
export async function keepTests(input, ask) {
  const { request, kept } = keepTestsRequest(input);
  const answer = await ask(request);
  if (answer.error) throw new KeepTestsError(`Nothing was kept: ${answer.error}`);
  const refused = answer.result.statements.find(entry => entry.error);
  if (refused) throw new KeepTestsError(`Nothing was kept: ${refused.error}`);
  return kept;
}

/** The computer's SQL reader: the `local_reader` its run-sql settings name (a JSON list, the program and its leading words,
 *  answering one request per line, as sql_here.py --lines does), in the OS account's own home, never $HOME. */
export function askThisComputersReader(home = userInfo().homedir) {
  const path = `${home}/.config/run-sql-in-my-database/settings.json`;
  let reader;
  try { reader = JSON.parse(readFileSync(path, 'utf8')).local_reader; } catch { reader = null; }
  if (!Array.isArray(reader) || !reader.length || !reader.every(part => typeof part === 'string' && part)) {
    throw new KeepTestsError(`This computer names no SQL reader: ${path} keeps local_reader, the program and its words (run-sql-in-my-database sql_here.py --keep-settings).`);
  }
  const program = reader[0].replace(/^~(?=\/|$)/, home);
  return request => new Promise((resolve, reject) => {
    const child = spawn(program, reader.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', reject);
    child.on('close', code => {
      const line = Buffer.concat(out).toString('utf8').split('\n').find(text => text.trim()) ?? '';
      let answer = null;
      try { answer = JSON.parse(line); } catch { answer = null; }
      if (answer && (answer.result || answer.error)) return resolve(answer);
      resolve({ error: Buffer.concat(err).toString('utf8').trim() || `the SQL reader exited ${code}` });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(`${JSON.stringify(request)}\n`);
  });
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  console.log = console.error; // the scoring code logs its decisions; this command's answer is its last stdout line
  Promise.resolve()
    .then(() => keepTests(JSON.parse(readFileSync(0, 'utf8') || '{}'), askThisComputersReader()))
    .then(result => process.stdout.write(`${JSON.stringify({ result })}\n`))
    .catch(error => {
      process.stdout.write(`${JSON.stringify({ error: error.message })}\n`);
      process.exitCode = 1;
    });
}
