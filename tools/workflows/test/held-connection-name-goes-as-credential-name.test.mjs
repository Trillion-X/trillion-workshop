// tools/workflows/read-data/workflow-rows.mjs: a name the engine holds as a connection goes to tool:run-sql-in-my-database as
// credential_name, never as database (the tool appends "-connection" to a database name, so the held name was refused).
// The engine's secrets:names answer and the tool are replaced by stubs; no database is reached.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { heldConnectionNames, sqlRows, targetOf } from '../read-data/workflow-rows.mjs';

const HELD = 'owner_for_who_runs_it-connection';
const setting = extra => ({ command: 'engine', tries: 1, ...extra });

// Answers secrets:names as the engine does (a prose line, then JSON), and records each request the tool is sent.
function engine(sent) {
  return (_command, args, options) => {
    if (args[1] === 'secrets:names') return `Answered by the engine on this computer.\n${JSON.stringify({ names: [HELD], hosts: {}, points: [] }, null, 2)}`;
    sent.push(JSON.parse(options.input));
    return JSON.stringify({ result: { rows: [{ ok: 1 }] } });
  };
}

test('a database name the engine holds as a connection is sent as credential_name, never as database', () => {
  const sent = [];
  assert.deepEqual(sqlRows('select 1', [], { run: engine(sent), setting: setting({ database: HELD }) }), [{ ok: 1 }]);
  assert.deepEqual(sent, [{ credential_name: HELD, sql: 'select 1', params: [] }]);
});

test('a database name the engine does not hold stays a database', () => {
  const sent = [];
  sqlRows('select 1', [], { run: engine(sent), setting: setting({ database: 'owner_for_who_runs_it' }) });
  assert.deepEqual(sent, [{ database: 'owner_for_who_runs_it', sql: 'select 1', params: [] }]);
});

test('a setting that names a credential_name is sent as credential_name, with no database read', () => {
  const sent = [];
  sqlRows('select 1', [], { run: engine(sent), setting: setting({ credential_name: HELD }) });
  assert.deepEqual(sent, [{ credential_name: HELD, sql: 'select 1', params: [] }]);
});

test('the held names are read from the engine answer after its prose line, and a list-less answer fails by name', () => {
  assert.deepEqual(heldConnectionNames({ run: engine([]) }), [HELD]);
  assert.throws(() => heldConnectionNames({ run: () => '{"hosts":{}}' }), /no held names list/);
  const missing = () => { const error = new Error('spawn engine ENOENT'); error.code = 'ENOENT'; throw error; };
  assert.throws(() => heldConnectionNames({ run: missing }), /not on this computer/);
});

test('targetOf sends a held name as credential_name and any other name as the database it is', () => {
  assert.deepEqual(targetOf({ database: HELD, command: 'engine' }, [HELD]), { credential_name: HELD });
  assert.deepEqual(targetOf({ database: 'shop_for_who_runs_it', command: 'engine' }, [HELD]), { database: 'shop_for_who_runs_it' });
});
