// tools/keep-a-postgres-database-on-a-computer/prepare-a-pool-unit.mjs
//
// A connection pool in front of a database server: the PgBouncer package's own unit (`pgbouncer.service`, no template), run by
// a drop-in as the unit's own user with the settings, access file and password lookup this module renders from the unit's
// `pool` and `reach`. start-a-computer knows no program; a unit that names this file as its `prepare` gets back the unit as the
// computer runs it, its files and the ports it opens.
//
// Why (Dec 1 2026): each pursuits server took about 134k new logins a day, about 1.5 a second. Every login forked a backend
// that read the catalogs again. The clients are short processes, one connection each (tool:run-sql-in-my-database opens one
// connection per call). So the pool runs in SESSION mode: a client keeps one server connection for as long as it is connected,
// and the server connection is reset with DISCARD ALL before the next client gets it. Transaction mode is refused, because
// run-sql sets statement_timeout, idle_in_transaction_session_timeout and the workflow cause for the whole session
// (set_config(..., false)). In transaction mode one actor's settings would reach another actor's statements.
//
// Who may connect is the unit's `reach`, in the access file's own grammar (the same hba rows a database unit's reach takes),
// checked by PgBouncer itself (auth_type hba). Passwords stay in the server: PgBouncer asks the server for a login's SCRAM
// verifier through one function (auth_query). It connects for that as its own login, `auth.login`, over the server's local
// socket with peer authentication, so no password of its own exists anywhere. The function answers only for logins that may
// log in and are neither superusers nor replication logins. With the verifier, PgBouncer logs the client in to the server
// itself (SCRAM pass-through) over `server` (an address the server's own access file admits with scram-sha-256).
import { hbaLine } from './prepare-a-database-unit.mjs';

const WORD = /^[A-Za-z0-9_.:/-]+$/;
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const DROP_IN = 'tools/keep-a-postgres-database-on-a-computer/pool-drop-in.conf';

/** The pool unit as the computer runs it. */
export function prepare(given) {
  const where = `unit ${given.unit}`;
  const { pool, reach, ...unit } = given;
  if (pool === null || typeof pool !== 'object') throw new Error(`${where} needs pool: { folder, listen, port, server, auth, sizes }`);
  const { folder, listen, port, server, auth, sizes = {}, mode = 'session', tls } = pool;
  if (mode !== 'session') throw new Error(`${where} pool mode ${JSON.stringify(mode)}: only session pools are kept, because a client's session settings (its time limits, its workflow cause) must never reach another client`);
  if (typeof folder !== 'string' || !folder.startsWith('/') || !WORD.test(folder)) throw new Error(`${where} pool.folder is the absolute folder its files are written in`);
  if (!Array.isArray(listen) || !listen.length || !listen.every(address => typeof address === 'string' && WORD.test(address))) throw new Error(`${where} pool.listen is the list of addresses it listens on`);
  if (!Number.isInteger(port)) throw new Error(`${where} pool.port is a number`);
  if (!WORD.test(server?.host ?? '') || !Number.isInteger(server?.port)) throw new Error(`${where} pool.server is { host, port }: where the database server admits its logins with scram-sha-256`);
  if (!IDENTIFIER.test(auth?.login ?? '') || !IDENTIFIER.test(auth?.database ?? '') || !(auth?.socket ?? '').startsWith('/') || !WORD.test(auth.socket)) {
    throw new Error(`${where} pool.auth is { login, database, socket }: the login the pool asks for verifiers as, over the server's local socket`);
  }
  if (!IDENTIFIER.test(unit.user ?? '') || unit.user !== auth.login) throw new Error(`${where} user must be pool.auth.login: peer authentication maps the pool's account to that login`);
  if (!Array.isArray(reach) || !reach.length) throw new Error(`${where} reach is a list of entries: who may connect to the pool`);
  const numbers = { max_client_conn: 500, default_pool_size: 20, ...sizes };
  if (!Object.values(numbers).every(Number.isInteger)) throw new Error(`${where} pool.sizes are numbers`);
  if (tls !== undefined && (typeof tls?.folder !== 'string' || !tls.folder.startsWith('/') || !WORD.test(tls.folder))) throw new Error(`${where} pool.tls is { folder }: where the copies of the computer's certificate (tls.crt) and key (tls.key) are kept for the pool's account`);
  const hba = reach.flatMap((entry, at) => (entry.hba ?? []).map(row => hbaLine(row, `${where} reach ${at}`)));
  const fn = `${auth.login}.verifier_of`;
  const settings = [
    '[databases]',
    // The pool's own lookups go over the local socket, where peer authentication admits its account as its login.
    `${auth.database} = host=${auth.socket} port=${server.port}`,
    `* = host=${server.host} port=${server.port}`,
    '',
    '[pgbouncer]',
    `listen_addr = ${listen.join(',')}`,
    `listen_port = ${port}`,
    'unix_socket_dir =',
    'pool_mode = session',
    'server_reset_query = DISCARD ALL',
    'auth_type = hba',
    `auth_hba_file = ${folder}/pg_hba.conf`,
    `auth_file = ${folder}/userlist.txt`,
    `auth_user = ${auth.login}`,
    `auth_dbname = ${auth.database}`,
    `auth_query = SELECT login, verifier FROM ${fn}($1)`,
    ...Object.entries(numbers).map(([name, value]) => `${name} = ${value}`),
    'ignore_startup_parameters = extra_float_digits',
    // The certificate is a copy the pool's account may read, kept current by a copy job that reloads the pool (PgBouncer reads its
    // TLS files again at a reload), so a renewal keeps every open connection.
    ...(tls ? ['client_tls_sslmode = allow', `client_tls_cert_file = ${tls.folder}/tls.crt`, `client_tls_key_file = ${tls.folder}/tls.key`, 'client_tls_protocols = tlsv1.3'] : []),
    'server_tls_sslmode = disable',
    // One journal line per login would be about 134k lines a day.
    'log_connections = 0',
    'log_disconnections = 0',
  ];
  // The verifier lookup, run by the server's own superuser over its socket each time the file changes.
  const lookup = [
    'SET client_min_messages = warning;',
    `DO $do$ BEGIN IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = '${auth.login}') THEN CREATE ROLE ${auth.login} LOGIN; END IF; END $do$;`,
    `ALTER ROLE ${auth.login} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS LOGIN;`,
    `CREATE SCHEMA IF NOT EXISTS ${auth.login} AUTHORIZATION postgres;`,
    `CREATE OR REPLACE FUNCTION ${fn}(asked text) RETURNS TABLE (login name, verifier text) LANGUAGE sql STABLE SECURITY DEFINER`,
    '  SET search_path = pg_catalog AS $fn$',
    '  SELECT rolname, rolpassword FROM pg_catalog.pg_authid',
    `  WHERE rolname = asked AND rolcanlogin AND NOT rolsuper AND NOT rolreplication AND rolname <> '${auth.login}'`,
    '    AND (rolvaliduntil IS NULL OR rolvaliduntil > now())',
    '$fn$;',
    `REVOKE ALL ON SCHEMA ${auth.login} FROM PUBLIC;`,
    `REVOKE ALL ON FUNCTION ${fn}(text) FROM PUBLIC;`,
    `GRANT USAGE ON SCHEMA ${auth.login} TO ${auth.login};`,
    `GRANT EXECUTE ON FUNCTION ${fn}(text) TO ${auth.login};`,
  ];
  const reload = [['systemctl', 'try-reload-or-restart', unit.unit]];
  return {
    unit: {
      ...unit,
      drop_ins: [...(unit.drop_ins ?? []), DROP_IN],
      settings_path: `${folder}/pgbouncer.ini`,
      files: [
        ...(unit.files ?? []),
        { path: `${folder}/pgbouncer.ini`, text: `${settings.join('\n')}\n`, then: reload },
        { path: `${folder}/pg_hba.conf`, text: hba.map(line => `${line}\n`).join(''), then: reload },
        // The pool's own login needs no password: the server admits it by peer authentication on its socket.
        { path: `${folder}/userlist.txt`, text: `"${auth.login}" ""\n`, then: reload },
        { path: `${folder}/verifier-lookup.sql`, text: `${lookup.join('\n')}\n`,
          then: [['runuser', '-u', 'postgres', '--', 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', auth.socket, '-p', String(server.port), '-d', auth.database, '-f', `${folder}/verifier-lookup.sql`]] },
      ],
    },
    firewall_allow: reach.flatMap(entry => entry.firewall_allow ?? []),
  };
}
