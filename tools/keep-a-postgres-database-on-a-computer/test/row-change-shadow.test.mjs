import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';
import { test } from 'node:test';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';

const require = createRequire(new URL('../../run-sql-in-my-database/package.json', import.meta.url));
const { default: EmbeddedPostgres } = await import(require.resolve('embedded-postgres'));
const install = readFileSync(new URL('../read-data/row-change-shadow.sql', import.meta.url), 'utf8');
const messagePrefix = 'row-change.v1';

function decodeMessages(rows) {
  return rows.flatMap(({ data }) => {
    if (data[0] !== 0x4d) return [];
    assert.equal(data[1], 1, 'the message is transactional');
    const prefixEnd = data.indexOf(0, 10);
    assert.equal(data.toString('utf8', 10, prefixEnd), messagePrefix);
    assert.equal(data.readUInt32BE(prefixEnd + 1), data.length - prefixEnd - 5);
    return [JSON.parse(data.toString('utf8', prefixEnd + 5))];
  });
}

test('owner shadow DDL preserves actual legacy payload defaults and rejects raw untrusted emission', { timeout: 60000 }, async t => {
  const reserved = createServer().listen(0, '127.0.0.1');
  await once(reserved, 'listening');
  const { port } = reserved.address();
  reserved.close();
  await once(reserved, 'close');
  const folder = await mkdtemp(join(tmpdir(), 'shadow-producer-'));
  const postgres = new EmbeddedPostgres({
    databaseDir: join(folder, 'db'), port,
    user: 'fixture', password: 'fixture', persistent: false, onLog: () => {},
    postgresFlags: ['-c', 'wal_level=logical', '-c', 'max_slot_wal_keep_size=128MB'],
  });
  await postgres.initialise();
  await postgres.start();
  t.after(async () => {
    await postgres.stop();
    await rmdir(folder);
  });
  const root = postgres.getPgClient('postgres', '127.0.0.1');
  await root.connect();
  try {
    await root.query('CREATE ROLE "watcher_Owner" NOLOGIN; CREATE ROLE fixture_writer NOLOGIN; CREATE ROLE fixture_deleter NOLOGIN; CREATE ROLE trusted_alias LOGIN; GRANT "watcher_Owner" TO trusted_alias');
    for (const configuration of [
      { database: 'watcher_clock', clock: 'clock_timestamp()', sequence: 'bigint GENERATED ALWAYS AS IDENTITY' },
      { database: 'watcher_now', clock: 'now()', sequence: "bigint DEFAULT nextval('public.row_changes_position_seq')" },
    ]) {
      const { database, clock, sequence } = configuration;
      await postgres.createDatabase(database);
      await root.query('ALTER DATABASE ' + database + ' OWNER TO "watcher_Owner"');
      const db = postgres.getPgClient(database, '127.0.0.1');
      await db.connect();
      try {
        await db.query('SET ROLE "watcher_Owner"');
        const setup = clock === 'now()' ? 'CREATE SEQUENCE public.row_changes_position_seq;' : '';
        await db.query(setup + `
          CREATE TABLE public.items (id int PRIMARY KEY, tracked bool NOT NULL, words text);
          CREATE TABLE public.row_changes (
            position ${sequence} PRIMARY KEY, txid xid8 DEFAULT pg_current_xact_id(),
            at timestamptz DEFAULT ${clock}, table_name text, op text,
            before jsonb, after jsonb, changed_by text DEFAULT current_user
          );
          CREATE FUNCTION public.record_row_change() RETURNS trigger LANGUAGE plpgsql AS $legacy$
          BEGIN
            INSERT INTO public.row_changes(table_name,op,before,after)
            VALUES (TG_TABLE_NAME,TG_OP,CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END);
            RETURN NULL;
          END;
          $legacy$;
          CREATE TRIGGER selective_add_change AFTER INSERT OR UPDATE ON public.items
            FOR EACH ROW WHEN (NEW.tracked) EXECUTE FUNCTION public.record_row_change();
          CREATE TRIGGER selective_remove AFTER DELETE ON public.items
            FOR EACH ROW WHEN (OLD.tracked) EXECUTE FUNCTION public.record_row_change();
          GRANT SELECT, INSERT, UPDATE, DELETE ON public.items TO fixture_writer, fixture_deleter;
          GRANT INSERT ON public.row_changes TO fixture_writer, fixture_deleter;
          GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO fixture_writer, fixture_deleter;
        `);
        await assert.rejects(db.query({ name: 'install-shadow', text: install }), /server must restrict raw/);
        await db.query('RESET ROLE; REVOKE EXECUTE ON FUNCTION pg_catalog.pg_logical_emit_message(boolean,text,text,boolean), pg_catalog.pg_logical_emit_message(boolean,text,bytea,boolean) FROM PUBLIC');
        await db.query('GRANT EXECUTE ON FUNCTION pg_catalog.pg_logical_emit_message(boolean,text,text,boolean), pg_catalog.pg_logical_emit_message(boolean,text,bytea,boolean) TO "watcher_Owner"');
        await db.query('SET ROLE "watcher_Owner"');
        await assert.rejects(db.query({ name: 'install-shadow', text: install }), /additional database login/);
        await db.query('BEGIN');
        await db.query("SELECT set_config('watcher_parity.trusted_owner_aliases', $1, true)", [JSON.stringify(['trusted_alias'])]);
        await db.query({ name: 'install-shadow', text: install });
        await db.query({ name: 'install-shadow', text: install });
        await db.query('COMMIT');
        await db.query('RESET ROLE');
        await db.query("SELECT pg_create_logical_replication_slot('fixture_" + database + "', 'pgoutput')");
        await db.query(`
          BEGIN;
          SET LOCAL ROLE fixture_writer;
          INSERT INTO public.items VALUES (1, false, 'ignored'), (2, true, 'original');
          SELECT pg_sleep(0.01);
          UPDATE public.items SET words = repeat('é', 1200) WHERE id = 2;
          SET LOCAL ROLE fixture_deleter;
          DELETE FROM public.items;
          COMMIT;
          BEGIN;
          INSERT INTO public.items VALUES (3, true, 'rolled back');
          ROLLBACK;
          `);
        for (const sql of [
          "SELECT pg_logical_emit_message(true,'row-change.v1','{}'::text)",
          "SELECT pg_logical_emit_message(true,'row-change.v1','{}'::bytea)",
        ]) {
          await db.query('SET ROLE fixture_writer');
          await assert.rejects(db.query(sql), /permission denied for function pg_logical_emit_message/);
          await db.query('RESET ROLE');
        }
        const { rows } = await db.query(`
          SELECT data FROM pg_logical_slot_get_binary_changes(
            $1, NULL, NULL, 'proto_version','1','publication_names','row_change_messages','messages','true'
          )
        `, ['fixture_' + database]);
        const { rows: legacy } = await db.query(`
          SELECT current_database() AS "where", txid::text, position::text, table_name AS place,
            CASE op WHEN 'INSERT' THEN 'added' WHEN 'UPDATE' THEN 'changed' ELSE 'removed' END AS change,
            at, before, after, changed_by
          FROM public.row_changes ORDER BY position
        `);
        const messages = decodeMessages(rows);
        assert.deepEqual(messages.map(m => ({ ...m, at: new Date(m.at) })), legacy);
        assert.deepEqual(messages.map(m => [m.change, m.changed_by]), [
          ['added', 'fixture_writer'], ['changed', 'fixture_writer'], ['removed', 'fixture_deleter'],
        ]);
        assert.equal(messages.at(-1).before.words.length, 1200);
        const times = new Set(messages.map(m => m.at));
        assert.equal(times.size === 1, clock === 'now()');
      } finally {
        await db.end();
      }
    }
  } finally {
    await root.end();
  }
});
