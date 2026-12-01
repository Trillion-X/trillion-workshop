import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const require = createRequire(new URL('../../run-sql-in-my-database/package.json', import.meta.url));
const { default: EmbeddedPostgres } = await import(require.resolve('embedded-postgres'));
const shadow = readFileSync(new URL('../read-data/row-change-shadow.sql', import.meta.url), 'utf8');
const finalProducer = readFileSync(new URL('../read-data/row-change-wal-only.sql', import.meta.url), 'utf8');
const cleanup = readFileSync(new URL('../read-data/row-change-wal-cleanup.sql', import.meta.url), 'utf8');
const eventPayloads = readFileSync(new URL('../read-data/row-change-event-payloads.sql', import.meta.url), 'utf8');
const activity = readFileSync(new URL('../read-data/row-change-activity.sql', import.meta.url), 'utf8');
const publication = 'row_change_messages';
const feed = 'fixture_changes';

async function messages(db) {
  const { rows } = await db.query(`
    SELECT data FROM pg_logical_slot_get_binary_changes($1, NULL, NULL,
      'proto_version', '1', 'publication_names', $2, 'messages', 'true')
  `, [feed, publication]);
  return rows.filter(({ data }) => data[0] === 0x4d).map(({ data }) => {
    const end = data.indexOf(0, 10);
    assert.equal(data[1], 1, 'the message is transactional');
    const prefix = data.toString('utf8', 10, end);
    assert.ok(['row-change.v1', 'row-change.cutover.v1'].includes(prefix));
    assert.equal(data.readUInt32BE(end + 1), data.length - end - 5);
    const payload = JSON.parse(data.toString('utf8', end + 5));
    return prefix === 'row-change.v1' ? payload : { cutover: payload };
  });
}

async function installAsOwner(db, name, sql, settings = {}) {
  await db.query('BEGIN; SET LOCAL ROLE "fixture_Owner"');
  try {
    for (const [key, value] of Object.entries(settings)) {
      await db.query('SELECT set_config($1, $2, true)', [`watcher_parity.${key}`, value]);
    }
    const answer = await db.query({ name, text: sql });
    await db.query('COMMIT');
    return answer;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

async function setupLegacy(db, clock, identity) {
  await db.query('SET ROLE "fixture_Owner"');
  if (!identity) await db.query('CREATE SEQUENCE public.row_changes_position_seq');
  const position = identity
    ? 'bigint GENERATED ALWAYS AS IDENTITY'
    : "bigint DEFAULT nextval('public.row_changes_position_seq'::regclass)";
  await db.query(`
    CREATE TABLE public.items (id int PRIMARY KEY, tracked bool NOT NULL DEFAULT false, words text);
    CREATE TABLE public.has_attribution (id int PRIMARY KEY, changed_by text DEFAULT 'established contract');
    CREATE TABLE public.independent_reader (id int PRIMARY KEY, confidential_data text);
    CREATE TABLE public.row_changes (
      position ${position} PRIMARY KEY, txid xid8 DEFAULT pg_current_xact_id(),
      at timestamptz DEFAULT ${clock}, table_name text, op text,
      before jsonb, after jsonb, changed_by text DEFAULT CURRENT_USER
    );
    CREATE FUNCTION public.record_row_change() RETURNS trigger LANGUAGE plpgsql AS $legacy$
    BEGIN
      INSERT INTO public.row_changes(table_name,op,before,after)
      VALUES (TG_TABLE_NAME,TG_OP,CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
                                CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END);
      RETURN NULL;
    END;
    $legacy$;
    CREATE TRIGGER item_added AFTER INSERT ON public.items
      FOR EACH ROW WHEN (NEW.tracked) EXECUTE FUNCTION public.record_row_change();
    CREATE TRIGGER item_changed AFTER UPDATE OF words ON public.items
      FOR EACH ROW WHEN (NEW.tracked) EXECUTE FUNCTION public.record_row_change();
    CREATE TRIGGER item_removed AFTER DELETE ON public.items
      FOR EACH ROW WHEN (OLD.tracked) EXECUTE FUNCTION public.record_row_change();
    CREATE TRIGGER disabled_update AFTER UPDATE ON public.items
      FOR EACH ROW EXECUTE FUNCTION public.record_row_change();
    ALTER TABLE public.items DISABLE TRIGGER disabled_update;
    CREATE TRIGGER existing_attribution_insert AFTER INSERT ON public.has_attribution
      FOR EACH ROW EXECUTE FUNCTION public.record_row_change();
    CREATE TRIGGER independent_reader_insert AFTER INSERT ON public.independent_reader
      FOR EACH ROW EXECUTE FUNCTION public.record_row_change();
    CREATE FUNCTION public.change_as_owner(writes text) RETURNS void
    LANGUAGE SQL SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
    AS $$ UPDATE public.items SET words=writes WHERE id=1 $$;
    GRANT INSERT (id, words) ON public.items TO fixture_scoped;
    GRANT INSERT (id, tracked, words) ON public.items TO fixture_booking_writer;
    GRANT SELECT ON public.independent_reader TO fixture_reporting;
  `);
  await db.query('RESET ROLE');
}

async function setupProjectedLegacy(db) {
  await db.query(`
    SET ROLE "fixture_Owner";
    CREATE TABLE public.calendar_tasks (
      id int PRIMARY KEY, status text, labels jsonb, assignee text, pursuit text, title text, details jsonb
    );
    CREATE FUNCTION public.record_row_change_of_columns() RETURNS trigger
    LANGUAGE plpgsql SET search_path TO pg_catalog, public, pg_temp AS $projected$
    DECLARE columns text[] := TG_ARGV;
    BEGIN
      INSERT INTO public.row_changes(table_name,op,before,after) VALUES (
        TG_TABLE_NAME,TG_OP,
        CASE WHEN TG_OP <> 'INSERT' THEN (SELECT jsonb_object_agg(col,to_jsonb(OLD)->col) FROM unnest(columns) col) END,
        CASE WHEN TG_OP <> 'DELETE' THEN (SELECT jsonb_object_agg(col,to_jsonb(NEW)->col) FROM unnest(columns) col) END
      );
      RETURN NULL;
    END;
    $projected$;
    CREATE TRIGGER tell_row_change_when_a_process_complaint_opens AFTER INSERT ON public.calendar_tasks
      FOR EACH ROW WHEN (NEW.labels ? 'process-complaint' AND NEW.status = 'To do'
        AND NOT (NEW.details ? 'told_as'))
      EXECUTE FUNCTION public.record_row_change_of_columns('id','status','labels','assignee','pursuit','title');
    CREATE TRIGGER tell_row_change_when_a_process_complaint_reopens AFTER UPDATE OF status ON public.calendar_tasks
      FOR EACH ROW WHEN (NEW.labels ? 'process-complaint' AND NEW.status = 'To do'
        AND OLD.status IS DISTINCT FROM NEW.status AND NOT (NEW.details ? 'told_as'))
      EXECUTE FUNCTION public.record_row_change_of_columns('id','status','labels','assignee','pursuit','title');
    CREATE TRIGGER disabled_projected_update AFTER UPDATE ON public.calendar_tasks
      FOR EACH ROW EXECUTE FUNCTION public.record_row_change_of_columns('id','status');
    ALTER TABLE public.calendar_tasks DISABLE TRIGGER disabled_projected_update;
    GRANT INSERT ON public.calendar_tasks TO fixture_booking_writer;
    RESET ROLE;
  `);
  const insert = `
    INSERT INTO public.calendar_tasks VALUES
      (9,'To do','["process-complaint"]','artist','work','Fix it',jsonb_build_object('words',repeat('x',2000)))
  `;
  await db.query('BEGIN; SET LOCAL ROLE fixture_alias');
  try {
    await db.query(insert);
    const { rows: [{ after }] } = await db.query('SELECT after FROM public.row_changes WHERE table_name=\'calendar_tasks\'');
    return { insert, after };
  } finally {
    await db.query('ROLLBACK');
  }
}

test('owner closes and drains the legacy log at an atomic WAL marker before cleanup', { timeout: 60_000 }, async t => {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  socket.close();
  await once(socket, 'close');

  const directory = await mkdtemp(join(tmpdir(), 'wal-only-producer-'));
  const postgres = new EmbeddedPostgres({
    databaseDir: join(directory, 'db'), port, user: 'fixture', password: 'fixture',
    persistent: false, onLog: () => {},
    postgresFlags: ['-c', 'wal_level=logical', '-c', 'max_slot_wal_keep_size=128MB'],
  });
  await postgres.initialise();
  await postgres.start();
  const root = postgres.getPgClient('postgres', '127.0.0.1');
  t.after(async () => {
    await root.end();
    await postgres.stop();
    await rmdir(directory);
  });
  await root.connect();
  await root.query(`
    CREATE ROLE "fixture_Owner" NOLOGIN;
    CREATE ROLE fixture_alias LOGIN;
    CREATE ROLE fixture_scoped LOGIN;
    CREATE ROLE fixture_booking_writer LOGIN;
    CREATE ROLE fixture_reporting LOGIN;
    GRANT "fixture_Owner" TO fixture_alias;
  `);

  for (const [database, clock, identity] of [
    ['legacy_identity', 'clock_timestamp()', true],
    ['legacy_sequence', 'now()', false],
    ['fresh_wal', null, false],
  ]) {
    await t.test(database, async () => {
      await postgres.createDatabase(database);
      await root.query('ALTER DATABASE ' + database + ' OWNER TO "fixture_Owner"');
      await root.query('REVOKE TEMPORARY ON DATABASE ' + database + ' FROM PUBLIC');
      const db = postgres.getPgClient(database, '127.0.0.1');
      await db.connect();
      try {
        const emitters = `pg_catalog.pg_logical_emit_message(boolean,text,text,boolean),
          pg_catalog.pg_logical_emit_message(boolean,text,bytea,boolean)`;
        await assert.rejects(installAsOwner(db, 'final-wal', finalProducer), /restrict raw logical message emission/);
        await db.query(`REVOKE EXECUTE ON FUNCTION ${emitters} FROM PUBLIC;
                        GRANT EXECUTE ON FUNCTION ${emitters} TO "fixture_Owner"`);
        if (!clock) {
          await db.query('SET ROLE "fixture_Owner"; CREATE TABLE public.items(id int PRIMARY KEY); RESET ROLE');
          await installAsOwner(db, 'final-wal', finalProducer, { attribution_sources: '["public.items"]' });
          await installAsOwner(db, 'final-wal', finalProducer);
          await db.query(`
            SET ROLE "fixture_Owner";
            CREATE TRIGGER tell_row_change AFTER INSERT ON public.items
              FOR EACH ROW EXECUTE FUNCTION watcher_parity.emit_source_row_change('hide-added-attribution');
            RESET ROLE;
          `);
          await db.query('SELECT pg_create_logical_replication_slot($1, $2)', [feed, 'pgoutput']);
          await db.query('SET ROLE fixture_alias; INSERT INTO public.items VALUES (1); RESET ROLE');
          const [fact] = await messages(db);
          assert.equal(fact.position, '1');
          assert.equal(fact.changed_by, 'fixture_alias');
          assert.deepEqual(fact.after, { id: 1 });
          assert.equal((await db.query('SELECT changed_by FROM public.items')).rows[0].changed_by, 'fixture_alias');
          await db.query('SELECT pg_drop_replication_slot($1)', [feed]);
          return;
        }

        await setupLegacy(db, clock, identity);
        const projectedLegacy = identity ? await setupProjectedLegacy(db) : null;
        if (identity) {
          await db.query('SET ROLE "fixture_Owner"');
          await db.query(eventPayloads);
          await db.query(activity);
          await db.query(`
            INSERT INTO change_event_payloads.fields VALUES ('items', '{"words":true}', '{"id":true}');
            INSERT INTO change_event_activity.per_second
              VALUES (date_trunc('second', clock_timestamp()) - interval '3 days', 1, 300);
            RESET ROLE;
          `);
          const [projected] = (await db.query(`
            SELECT change_event_payloads.project(
              '{"attributes":{"test":false,"private":"omitted"},"id":"row","unused":"omitted"}'::jsonb,
              '{"attributes":{"test":true},"id":true}'::jsonb
            ) AS image
          `)).rows;
          assert.deepEqual(projected.image, { attributes: { test: false }, id: 'row' });
        }
        await installAsOwner(db, 'shadow-wal', shadow, { trusted_owner_aliases: '["fixture_alias"]' });
        await db.query('SELECT pg_create_logical_replication_slot($1, $2)', [feed, 'pgoutput']);
        await db.query(`
          SET ROLE fixture_alias;
          SELECT setval('public.row_changes_position_seq', 40, true);
          INSERT INTO public.items VALUES (1, true, 'before');
          RESET ROLE;
        `);
        const [first] = await messages(db);
        assert.equal(first.position, '41');
        assert.equal(first.changed_by, 'fixture_alias');
        const readEvent = async fact => (await db.query(
          'SELECT change_event_payloads.read($1) AS event', [`${fact.where}:${fact.txid}:${fact.position}`],
        )).rows[0].event;
        if (identity) {
          const [counted] = (await db.query(`
            SELECT * FROM change_event_activity.count_day(clock_timestamp() + interval '1 second')
          `)).rows;
          assert.equal(counted.changes, '1');
          assert.deepEqual((await db.query('SELECT changes FROM change_event_activity.per_second')).rows, [{ changes: '1' }]);
          const recorded = await readEvent(first);
          assert.equal(recorded.before, null);
          assert.deepEqual(recorded.after, { id: 1 });
          assert.equal(recorded.op, 'INSERT');
        }
        const { rows: [slot] } = await db.query(
          'SELECT confirmed_flush_lsn::text AS boundary FROM pg_replication_slots WHERE slot_name=$1', [feed],
        );

        const capture = 'fixture-cutover';
        const scoped = [{ actor: 'fixture_booking_writer', source: 'public.items', operation: 'INSERT' }];
        if (projectedLegacy) {
          scoped.push({ actor: 'fixture_booking_writer', source: 'public.calendar_tasks', operation: 'INSERT' });
        }
        const settings = {
          cutover_capture: capture, cutover_slot: feed, cutover_lsn: slot.boundary,
          attribution_sources: '["public.items","public.has_attribution"]',
          scoped_emitters: JSON.stringify(scoped),
        };
        await assert.rejects(
          installAsOwner(db, 'final-wal', finalProducer, { ...settings, cutover_lsn: 'F/F' }),
          /cover the verified closing WAL position/,
        );
        await assert.rejects(
          installAsOwner(db, 'final-wal', finalProducer, {
            ...settings, attribution_sources: '["public.items","public.independent_reader"]',
          }),
          /would expose a new column/,
        );
        assert.equal((await db.query(`
          SELECT count(*)::int AS n FROM pg_attribute
          WHERE attrelid='public.items'::regclass AND attname='changed_by'
        `)).rows[0].n, 0);
        const oldWriter = postgres.getPgClient(database, '127.0.0.1');
        await oldWriter.connect();
        try {
          await oldWriter.query("BEGIN; SET LOCAL ROLE fixture_alias; UPDATE public.items SET words='before phase' WHERE id=1");
          let completed = false;
          const switching = installAsOwner(db, 'final-wal', finalProducer, settings).then(() => { completed = true; });
          const lock = await oldWriter.query(`
            SELECT EXISTS (
              SELECT 1 FROM pg_locks WHERE locktype='relation' AND relation='public.items'::regclass
                AND mode='ShareRowExclusiveLock' AND NOT granted
            ) AS waiting
          `);
          if (!lock.rows[0].waiting) await oldWriter.query('SELECT pg_sleep(0.02)');
          assert.equal(completed, false, 'the producer cannot switch ahead of an in-progress source write');
          await oldWriter.query('COMMIT');
          await switching;
        } finally {
          await oldWriter.end();
        }
        await installAsOwner(db, 'final-wal', finalProducer, settings);
        await assert.rejects(
          installAsOwner(db, 'final-wal', finalProducer, { ...settings, cutover_capture: 'another-capture' }),
          /different capture/,
        );
        const { rows: [{ phase }] } = await db.query('SELECT watcher_parity.row_change_cutover() AS phase');
        assert.equal(phase.capture, capture);
        assert.equal(phase.slot, feed);
        assert.deepEqual(phase.attributed_sources, ['public.items']);
        assert.equal((await db.query('SELECT changed_by FROM public.items WHERE id=1')).rows[0].changed_by, null);
        assert.equal(phase.legacy_through.position, '42');
        assert.notEqual(phase.legacy_through.txid, first.txid);
        await assert.rejects(db.query("DELETE FROM public.row_changes"), /closed for cutover/);
        const needed = {
          cutover_capture: capture,
          cutover_delivery_lsn: phase.marker_lsn,
          old_through: JSON.stringify(phase.legacy_through),
        };
        await assert.rejects(
          installAsOwner(db, 'cleanup-wal', cleanup, needed),
          /production phase is not confirmed/,
        );

        // A narrow feedback writer still succeeds outside the recorder's predicate and cannot emit a counterfeit change.
        await db.query("SET ROLE fixture_scoped; INSERT INTO public.items (id,words) VALUES (2,'ordinary feedback')");
        await assert.rejects(
          db.query("SELECT pg_logical_emit_message(true, 'row-change.v1', '{}'::text)"), /permission denied/,
        );
        await assert.rejects(
          db.query("INSERT INTO public.items VALUES (3,true,'claim the predicate')"), /permission denied/,
        );
        await db.query(`
          SELECT set_config('watcher_parity.change_actor', 'spoofed', false);
          SELECT public.change_as_owner('through a definer');
          RESET ROLE;
          BEGIN;
          SET LOCAL ROLE fixture_alias;
          UPDATE public.items SET tracked = true WHERE id=1;
          UPDATE public.items SET words='updated' WHERE id=1;
          SELECT pg_sleep(0.02);
          DELETE FROM public.items WHERE id=1;
          COMMIT;
          BEGIN;
          SET LOCAL ROLE fixture_alias;
          INSERT INTO public.items VALUES (3,true,'rolled back');
          ROLLBACK;
          SET ROLE fixture_alias;
          INSERT INTO public.items VALUES (4,true,'after rollback');
          RESET ROLE;
        `);
        const [pendingOld, marker, throughDefiner, updated, removed, afterRollback] = await messages(db);
        assert.equal(pendingOld.position, '42');
        assert.equal(pendingOld.after.words, 'before phase');
        assert.deepEqual(marker, { cutover: { where: database, capture } });
        assert.deepEqual(
          [throughDefiner, updated, removed, afterRollback].map(e => [e.position, e.change, e.changed_by, e.where]),
          [
            ['43', 'changed', 'fixture_Owner', database],
            ['44', 'changed', 'fixture_alias', database],
            ['45', 'removed', 'fixture_alias', database],
            ['47', 'added', 'fixture_alias', database],
          ],
        );
        assert.equal(updated.before.words, 'through a definer');
        assert.equal(updated.after.words, 'updated');
        assert.equal(Object.hasOwn(updated.before, 'changed_by'), false);
        if (identity) {
          const [counted] = (await db.query(`
            SELECT * FROM change_event_activity.count_day(clock_timestamp() + interval '1 second')
          `)).rows;
          assert.equal(counted.changes, '6', 'count the old and new writers once, and skip the rolled-back write');
          const recorded = await readEvent(updated);
          assert.deepEqual(recorded.before, { words: 'through a definer' });
          assert.deepEqual(recorded.after, { id: 1 });
          assert.equal(recorded.changed_by, 'fixture_alias');
          assert.equal((await readEvent(removed)).after, null);
          assert.equal(await readEvent({ ...updated, where: 'other_source' }), null);
          assert.equal(await readEvent({ ...updated, position: '9223372036854775808' }), null);
          assert.deepEqual((await db.query(
            'SELECT position::text FROM change_event_payloads.events ORDER BY position',
          )).rows.map(row => row.position), ['41', '42', '43', '44', '45', '47']);
          await db.query("UPDATE change_event_payloads.events SET kept_at = clock_timestamp() - interval '8 days'");
          await assert.rejects(
            db.query('SELECT change_event_payloads.prune(NULL)'), /verified inventory/,
          );
          const protectedKey = `${updated.where}:${updated.txid}:${updated.position}`;
          const [pruned] = (await db.query('SELECT change_event_payloads.prune($1) AS removed', [[protectedKey]])).rows;
          assert.equal(pruned.removed, '5');
          assert.deepEqual(await readEvent(updated), recorded);
        }
        assert.equal(Object.hasOwn(updated.after, 'changed_by'), false);
        assert.equal(removed.before.words, 'updated');
        assert.equal(removed.after, null);
        assert.equal(updated.txid, removed.txid);
        assert.equal(updated.at === removed.at, clock === 'now()');
        assert.equal((await db.query('SELECT count(*)::int AS n FROM public.row_changes')).rows[0].n, 2);
        const { rows: [{ confirmed }] } = await db.query(
          'SELECT confirmed_flush_lsn::text AS confirmed FROM pg_replication_slots WHERE slot_name=$1', [feed],
        );
        needed.cutover_delivery_lsn = confirmed;
        await assert.rejects(
          installAsOwner(db, 'cleanup-wal', cleanup, { ...needed, old_through: '{}' }),
          /legacy reader has not reached/,
        );
        if (projectedLegacy) {
          await db.query(`
            SET ROLE "fixture_Owner";
            CREATE TRIGGER leftover_projection AFTER INSERT ON public.calendar_tasks
              FOR EACH ROW EXECUTE FUNCTION public.record_row_change_of_columns('id');
            RESET ROLE;
          `);
          await assert.rejects(installAsOwner(db, 'final-wal', finalProducer, settings), /projected legacy recorder still has triggers/);
          await assert.rejects(installAsOwner(db, 'cleanup-wal', cleanup, needed), /depend on it/);
          await db.query('SET ROLE "fixture_Owner"; DROP TRIGGER leftover_projection ON public.calendar_tasks; RESET ROLE');
        }
        await db.query('CREATE VIEW public.old_log_consumer AS SELECT position FROM public.row_changes');
        await assert.rejects(installAsOwner(db, 'cleanup-wal', cleanup, needed), /depend on it/);
        assert.equal((await db.query('SELECT count(*)::int AS n FROM public.row_changes')).rows[0].n, 2);
        await db.query('DROP VIEW public.old_log_consumer');
        await installAsOwner(db, 'cleanup-wal', cleanup, needed);
        await installAsOwner(db, 'cleanup-wal', cleanup, needed);
        await installAsOwner(db, 'final-wal', finalProducer);
        const { rows: [objects] } = await db.query(`
          SELECT to_regclass('public.row_changes') AS old_table,
            to_regclass('public.row_changes_position_seq') AS old_sequence,
            to_regprocedure('public.record_row_change()') AS old_recorder,
            to_regprocedure('public.record_row_change_of_columns()') AS old_projected_recorder,
            to_regprocedure('watcher_parity.shadow_row_change()') AS old_shadow,
            (SELECT tgenabled FROM pg_trigger WHERE tgname='disabled_update') AS disabled,
            (SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgname='item_changed') AS update_trigger
        `);
        assert.deepEqual(
          [objects.old_table, objects.old_sequence, objects.old_recorder, objects.old_projected_recorder, objects.old_shadow, objects.disabled],
          [null, null, null, null, null, 'D'],
        );
        assert.match(objects.update_trigger, /AFTER UPDATE OF words .* WHEN \(new.tracked\)/i);
        await db.query('SET ROLE fixture_alias; INSERT INTO public.items VALUES (5,true); RESET ROLE');
        const booking = postgres.getPgClient(database, '127.0.0.1');
        await booking.connect();
        try {
          await booking.query('SET SESSION AUTHORIZATION fixture_booking_writer');
          await booking.query("SET watcher_parity.changed_by = 'fixture_Owner'");
          await assert.rejects(booking.query("SELECT pg_logical_emit_message(true, 'row-change.v1', '{}'::text)"), /permission denied/);
          await assert.rejects(booking.query(`
            SELECT watcher_parity.write_scoped_change(now(), 'fixture_booking_writer', 'public.items',
              'INSERT', NULL, '{"id":100}'::jsonb)
          `), /cannot emit this trigger change/);
          await booking.query("INSERT INTO public.items VALUES (6,true,'scoped booking')");
          await root.query('GRANT TEMPORARY ON DATABASE ' + database + ' TO fixture_booking_writer');
          await assert.rejects(booking.query("INSERT INTO public.items VALUES (7,true,'now too powerful')"), /cannot emit this trigger change/);
          await root.query('REVOKE TEMPORARY ON DATABASE ' + database + ' FROM fixture_booking_writer');
        } finally {
          await booking.end();
        }
        await db.query('SET ROLE fixture_alias; INSERT INTO public.has_attribution(id) VALUES (8); RESET ROLE');
        await db.query('SET ROLE fixture_reporting');
        const independentRead = await db.query('SELECT * FROM public.independent_reader');
        assert.deepEqual(independentRead.fields.map(field => field.name), ['id', 'confidential_data']);
        await db.query('RESET ROLE');
        const afterCleanup = await messages(db);
        assert.deepEqual(afterCleanup.map(change => [change.position, change.changed_by, change.after.id]), [
          ['48', 'fixture_alias', 5], ['49', 'fixture_booking_writer', 6], ['50', 'fixture_alias', 8],
        ]);
        assert.equal(Object.hasOwn(afterCleanup[1].after, 'changed_by'), false);
        assert.equal(afterCleanup[2].after.changed_by, 'established contract');
        assert.deepEqual((await db.query('SELECT id,changed_by FROM public.items WHERE id IN (5,6) ORDER BY id')).rows, [
          { id: 5, changed_by: 'fixture_alias' }, { id: 6, changed_by: 'fixture_booking_writer' },
        ]);
        if (projectedLegacy) {
          const { rows: [trigger] } = await db.query(`
            SELECT tgenabled FROM pg_trigger WHERE tgname='disabled_projected_update'
          `);
          assert.equal(trigger.tgenabled, 'D');
          await db.query(`SET SESSION AUTHORIZATION fixture_booking_writer; ${projectedLegacy.insert}; RESET SESSION AUTHORIZATION`);
          await db.query(`
            SET ROLE fixture_alias;
            UPDATE public.calendar_tasks SET status='Done' WHERE id=9;
            UPDATE public.calendar_tasks SET status='To do' WHERE id=9;
            UPDATE public.calendar_tasks SET title='Edited' WHERE id=9;
            UPDATE public.calendar_tasks SET status='To do' WHERE id=9;
            INSERT INTO public.calendar_tasks VALUES
              (10,'To do','["process-complaint"]','artist','work','Ignore', '{"told_as":{}}');
            RESET ROLE;
          `);
          const [opened, reopened, ...unexpected] = await messages(db);
          assert.deepEqual(unexpected, []);
          assert.equal(opened.changed_by, 'fixture_booking_writer');
          assert.equal(opened.change, 'added');
          assert.equal(opened.before, null);
          assert.deepEqual(opened.after, projectedLegacy.after);
          assert.equal(Object.hasOwn(opened.after, 'details'), false);
          assert.equal(reopened.changed_by, 'fixture_alias');
          assert.equal(reopened.change, 'changed');
          assert.deepEqual(reopened.before, { ...projectedLegacy.after, status: 'Done' });
          assert.deepEqual(reopened.after, opened.after);
        }
        await db.query('SELECT pg_drop_replication_slot($1)', [feed]);
      } finally {
        await db.end();
      }
    });
  }
});
