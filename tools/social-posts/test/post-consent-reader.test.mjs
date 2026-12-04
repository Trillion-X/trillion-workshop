// The real post consent functions and a nonprivileged reader over isolated Postgres.
// Invented subjects only. Owner-created test claims exercise the stored binding; this
// does not mint a production use ticket or claim a native installation proof.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { startStore } from '../../better-auth-official/test-fixtures/embedded-store.mjs';
const requirePg = createRequire(new URL('../../better-auth-official/package.json', import.meta.url));
const { Client } = requirePg('pg');
const stack = readFileSync(new URL('../../workflows/sql/consent-stack.sql', import.meta.url), 'utf8');
const fence = readFileSync(new URL('../read-data/post-consent-fence.sql', import.meta.url), 'utf8');
let store;
before(async () => { store = await startStore(); });
after(async () => { await store?.stop(); });

test('the existing Boolean boundary preserves full consent checks without exposing private tables', async (t) => {
  const connectionString = await store.database();
  const db = new Client({ connectionString });
  await db.connect();
  t.after(() => db.end());
  const database = (await db.query('SELECT current_database() AS name')).rows[0].name;
  assert.match(database, /^store_[0-9]+$/);
  await db.query(`CREATE ROLE post_consent_fixture_owner NOLOGIN NOSUPERUSER NOBYPASSRLS;
    CREATE ROLE post_consent_fixture_reader NOLOGIN NOSUPERUSER NOBYPASSRLS;
    ALTER DATABASE "${database}" OWNER TO post_consent_fixture_owner;
    SET ROLE post_consent_fixture_owner`);
  await db.query(stack);
  await db.query(`INSERT INTO use_settings(name,value) VALUES('purpose_when_unstated','manage');
    INSERT INTO use_grants(id,subject,purpose,surface,effect,evidence,given_at,recorded_by) VALUES
      ('fixture-manage','','manage','','allow','isolated fixture',now(),'fixture'),
      ('fixture-allowed','person:allowed','publish','','allow','isolated fixture',now(),'fixture'),
      ('fixture-private','person:private','publish','','deny','isolated fixture',now(),'fixture'),
      ('fixture-coach','person:private','coach','','allow','isolated fixture',now(),'fixture');
    INSERT INTO material_subjects(id,material,subject,how,found_by) VALUES
      (1,'image/allowed','person:allowed','appears','fixture'),
      (2,'image/private','person:private','appears','fixture');
    INSERT INTO person_aliases(alias,person,source) VALUES ('private student','person:private','fixture');
    ALTER TABLE post ENABLE ROW LEVEL SECURITY;
    ALTER TABLE post FORCE ROW LEVEL SECURITY;
    CREATE POLICY consent_fence ON post FOR ALL
      USING (NOT EXISTS (SELECT 1 FROM post_refusals_for_value(value,run_purpose(),run_surface())))
      WITH CHECK (NOT EXISTS (SELECT 1 FROM post_refusals_for_value(value,run_purpose(),run_surface())));
    GRANT USAGE ON SCHEMA public TO post_consent_fixture_reader;
    GRANT SELECT ON post TO post_consent_fixture_reader`);
  const posts = [
    ['allowed-material', { caption: 'A clear tennis idea.', media: [{ material: 'image/allowed' }] }],
    ['allowed-text', { caption: 'A general tennis idea.' }],
    ['denied-material', { caption: 'A private lesson.', media: [{ material: 'image/private' }] }],
    ['denied-caption-alias', { caption: 'Private Student explains the lesson.' }],
    ['denied-alt-alias', { alt: 'Private Student at practice.' }],
    ['denied-platform-alias', { caption_by_platform: { instagram: 'Private Student at practice.' } }],
    ['denied-unexamined-material', { media: [{ material: 'image/unexamined' }] }],
    ['denied-structured-person', { people: ['Unapproved Person'] }],
  ];
  for (const [id, value] of posts) await db.query(
    'INSERT INTO post(post_id,person,status,value) VALUES($1,$2,$3,$4)',
    [id, 'fixture-owner', 'draft', value]);
  const snapshot = async () => (await db.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY post_id) FROM post p) AS posts,
    (SELECT jsonb_agg(to_jsonb(g) ORDER BY id) FROM use_grants g) AS grants,
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM material_subjects s) AS subjects`)).rows[0];
  const before = await snapshot();
  async function asReader(purpose, body) {
    await db.query('BEGIN');
    try {
      await db.query(`INSERT INTO use_binding.claims(nonce,xact,purpose,surface,claimed_by,until)
        VALUES('fixture-'||pg_current_xact_id()::text,pg_current_xact_id(),$1,'social/instagram',current_user,now()+interval '1 minute')`, [purpose]);
      await db.query('SET LOCAL ROLE post_consent_fixture_reader');
      return await body();
    } finally { await db.query('ROLLBACK'); }
  }
  async function refused(sql, pattern = /permission denied/) {
    await db.query('SAVEPOINT rights_check');
    try { await assert.rejects(db.query(sql), pattern); }
    finally { await db.query('ROLLBACK TO SAVEPOINT rights_check'); }
  }
  const ids = async () => (await db.query('SELECT post_id FROM post ORDER BY post_id')).rows.map(r => r.post_id);

  await t.test('the current invoker policy reproduces the real reader failure', async () => {
    await asReader('publish', () => refused('SELECT post_id FROM post', /permission denied for table material_subjects/));
  });
  await t.test('a rollback trial changes neither the rows nor the installed policy', async () => {
    await db.query('BEGIN');
    try {
      await db.query(fence);
      const actual = (await db.query(`SELECT post_id,material_allowed_post(value,'publish','social/instagram') AS allowed,
        NOT EXISTS(SELECT 1 FROM post_refusals_for_value(value,'publish','social/instagram')) AS previous_result
        FROM post ORDER BY post_id`)).rows;
      assert.deepEqual(actual.filter(r => r.allowed).map(r => r.post_id), ['allowed-material','allowed-text']);
      assert.ok(actual.every(r => r.allowed === r.previous_result));
    } finally { await db.query('ROLLBACK'); }
    assert.deepEqual(await snapshot(), before);
    await asReader('publish', () => refused('SELECT post_id FROM post', /permission denied for table material_subjects/));
  });
  await db.query(fence);
  await t.test('the real reader gets allowed rows and all richer negative cases stay refused', async () => {
    await asReader('publish', async () => {
      assert.deepEqual(await ids(), ['allowed-material','allowed-text']);
      const observed = (await db.query(`SELECT current_user AS reader,run_purpose() AS purpose,
        run_surface() AS surface,row_security_active('public.post'::regclass) AS fenced`)).rows[0];
      assert.deepEqual(observed, { reader:'post_consent_fixture_reader',purpose:'publish',surface:'social/instagram',fenced:true });
      await db.query("SELECT set_config('trillion.purpose','manage',true)");
      assert.deepEqual(await ids(), ['allowed-material','allowed-text'], 'a caller setting cannot replace the stored use');
    });
  });
  await t.test('the reader cannot read or change private consent data or replace dependencies', async () => {
    await asReader('publish', async () => {
      for (const table of ['material_subjects','use_grants','person_aliases','use_binding.claims'])
        await refused('SELECT * FROM '+table);
      await refused("UPDATE post SET value='{}'");
      await refused("CREATE FUNCTION public.post_refusals_for_value(text) RETURNS boolean LANGUAGE sql AS 'SELECT true'");
      await db.query("CREATE TEMP TABLE material_subjects(material text,subject text,how text)");
      await db.query("SET LOCAL search_path TO pg_temp,public");
      assert.deepEqual(await ids(), ['allowed-material','allowed-text'], 'temporary names cannot replace the owner tables');
    });
  });
  await t.test('authorized management stays intact and the repair changes no grants or post data', async () => {
    await asReader('manage', async () => {
      assert.deepEqual(await ids(), posts.map(([id]) => id).sort());
    });
    assert.deepEqual(await snapshot(), before);
    const observed = (await db.query(`SELECT p.prosecdef AS definer,p.proconfig AS config,
      pg_get_userbyid(p.proowner) AS owner,c.relrowsecurity,c.relforcerowsecurity
      FROM pg_proc p CROSS JOIN pg_class c
      WHERE p.oid='public.material_allowed_post(jsonb,text,text)'::regprocedure AND c.oid='public.post'::regclass`)).rows[0];
    assert.equal(observed.definer,true);
    assert.equal(observed.owner,'post_consent_fixture_owner');
    assert.ok(observed.config.includes('search_path=pg_catalog, public, pg_temp'));
    assert.equal(observed.relrowsecurity,true);
    assert.equal(observed.relforcerowsecurity,true);
  });
});

