// Native workflows inherit only the SQL owner's configured Python companion.
// No caller can supply a program, environment, settings path, or shell command.
import { execFile } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, delimiter } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const exec = promisify(execFile);
const PYTHON = /^python(?:3(?:\.\d+)*)?$/;
export const IMPORT_PROBE = 'import json, os, ssl, sys, certifi, psycopg2; ca = certifi.where(); ssl.create_default_context(cafile=ca); print(json.dumps({"protocol":"configured-native-python/1","executable":os.path.realpath(sys.executable),"version":sys.version.split()[0],"certifi":certifi.__file__,"psycopg2":psycopg2.__file__,"sslrootcert":ca}))';

export function checkedReader(argv) {
  if (!Array.isArray(argv) || !argv.length || !argv.every(word => typeof word === 'string' && word && !/[\0\r\n]/.test(word))
      || !isAbsolute(argv[0]) || !PYTHON.test(basename(argv[0]))) {
    throw new Error('The SQL owner must name an absolute Python local_reader; no other interpreter is substituted.');
  }
  return argv;
}

/** The fixed probe runs through the very companion inherited by native children. */
export async function configuredPython(argv, { path = process.env.PATH ?? '', probe = exec } = {}) {
  const reader = checkedReader(argv);
  const executable = realpathSync(reader[0]);
  const folder = mkdtempSync(join(realpathSync(tmpdir()), 'original-wf-python-'));
  const close = () => rmSync(folder, { recursive: true, force: true });
  try {
    const companion = join(folder, 'python3');
    symlinkSync(executable, companion);
    const { stdout } = await probe(companion, ['-I', '-c', IMPORT_PROBE], { encoding: 'utf8', timeout: 10000, maxBuffer: 16384, shell: false });
    const proof = JSON.parse(stdout);
    if (proof.protocol !== 'configured-native-python/1' || proof.executable !== executable || !/^3\./.test(proof.version ?? '')
        || ![proof.certifi, proof.psycopg2, proof.sslrootcert].every(value => typeof value === 'string' && isAbsolute(value))) {
      throw new Error('The isolated Python dependency probe did not prove the configured interpreter and TLS roots.');
    }
    return { env: { PATH: folder + delimiter + path }, proof: { ...proof, configured_program: reader[0], source: 'run-sql-in-my-database local_reader' }, close };
  } catch (error) {
    close();
    throw new Error('The configured isolated Python environment is unavailable: ' + error.message);
  }
}

export async function sqlOwner(source) {
  if (!source || !isAbsolute(source)) throw new Error('An installed Workshop source_tree is required.');
  const owner = await import(pathToFileURL(join(source, 'tools/run-sql-in-my-database/do-work/sql-reader.mjs')).href);
  return { ...owner, reader: checkedReader(owner.sqlReader()) };
}

export function nativeWithConfiguredPython(runNativeHost, source, prepare = configuredPython, readOwner = sqlOwner) {
  return async (args, stdin, actor) => {
    if (!['answer', 'show', 'correct-guarded', 'reconcile-run-subject'].includes(args[0])) return runNativeHost(args, stdin, actor);
    let runtime;
    try {
      const owner = await readOwner(source);
      runtime = await prepare(owner.reader);
    } catch (error) {
      return { code: null, started: false, stdout: '', stderr: error.message, environment_refused: true };
    }
    try {
      const answer = await runNativeHost(args, stdin, actor, runtime.env);
      return { ...answer, native_environment: runtime.proof };
    } finally { runtime.close(); }
  };
}

/** Reuse the native workflow/SQL owners' own database and table settings. */
export async function resumeAuthority(source, workflow, task) {
  const owner = await sqlOwner(source);
  const { databaseOf, SETTING } = await import(pathToFileURL(join(source, 'tools/workflows/read-data/workflow-rows.mjs')).href);
  if (!/^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?$/.test(SETTING.table)) throw new Error('The workflow owner table is not a plain identifier.');
  const response = await owner.askTheReader(owner.reader, {
    database: databaseOf(),
    sql: `SELECT r.recipe, r.kept_at, md5(r.definition::text) AS definition_mark, r.definition->'starts_only_inside' AS parents, c.id AS task, c.status, c.taken_by, c.taken_at, c.details->'take_request' AS take_request FROM ${SETTING.table} r CROSS JOIN calendar_tasks c WHERE r.recipe=$1 AND c.id=$2`,
    params: [workflow, task],
  });
  if (response.exit_code !== 0 || !Array.isArray(response.result?.rows) || response.result.rows.length !== 1) {
    throw new Error('The current workflow restriction and original task claim were not read uniquely from their owners.');
  }
  return response.result.rows[0];
}
