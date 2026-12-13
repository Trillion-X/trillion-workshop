// Local preparation of explicitly synthetic temporary PostgreSQL tests; no canonical writer is invoked here.
import { applyCorrection, hash } from '../do-work/correct-checks-read-bindings.mjs';
import { REVIEWED_CLAIM_GUARD } from '../do-work/correct-a-stored-step-on-this-computer.mjs';
import { BACK_UP_ORIGINAL, EXACT_RECEIPT, FULL_ORIGINAL, TERMINAL_ROLLBACK, RECIPE_SCOPE_LOCK } from '../do-work/adopt-reviewed-correction-with-backup.mjs';


export async function syntheticPostgresFixtures() {
const first = { id: 'answer', kind: 'return', config: { value: 'before' } };
const last = { ...first, config: { value: 'after' } };
const row = { recipe: 'workflow:adoption-fixture', definition: { steps: [first], edges: [] },
  input_schema: { type: 'object' }, source: { prior: 'preserved' }, kept_at: '2001-01-01T00:00:00.123456+00:00',
  title: 'Preserve this metadata', metadata: { untouched_integer: '__large_integer__' } };
const token = '2001-01-01 00:00:00.123456+00';
const rule = { recipe: row.recipe, name: 'adoption-fixture', source_key: 'fixture', why: 'Temporary PostgreSQL fixture only.',
  steps: [{ step: 'answer', original_step_sha256: hash(first), corrected_step_sha256: hash(last),
    changes: [{ path: ['config', 'value'], value_before: 'before', value_after: 'after' }] }] };
async function captureMutation(heldRule) {
  let mutation; const sentinel = Symbol();
  try {
    await applyCorrection({ database: 'fixture', by: 'ai:synthetic-fixture', rule: heldRule, source_identity: '1f:' + 'c'.repeat(64) }, {
      sqlRows: (sql, params) => {
        if (sql.startsWith('select recipe')) return [{ ...row, read_kept_at: token, source_is_sql_null: false }];
        mutation = { sql, params }; throw Object.assign(new Error('Stop fixture before mutation'), { sentinel });
      },
    });
  } catch (error) { if (error.sentinel !== sentinel) throw error; }
  return mutation;
}
const mutation = await captureMutation(rule);
const schemaRule = { ...rule, name: 'adoption-schema-fixture', steps: [], input_schema: {
  original_sha256: hash(row.input_schema), corrected_sha256: hash({ ...row.input_schema, description: 'Reviewed schema only' }),
  changes: [{ path: ['description'], value_after: 'Reviewed schema only' }],
} };
const schemaMutation = await captureMutation(schemaRule);
const renamed = sql => sql.replaceAll('public.calendar_tasks', 'pg_temp.ws3_adoption_tasks')
  .replaceAll('public.users', 'pg_temp.ws3_adoption_users')
  .replaceAll('public.workflow_recipes', 'pg_temp.ws3_adoption_recipes')
  .replaceAll('public.workflow_recipe_backups', 'pg_temp.ws3_adoption_backups')
  .replaceAll('public.row_changes', 'pg_temp.ws3_adoption_history');
const identity = '1f:' + '1'.repeat(64);
const request = { task_id: 'record:calendar-task:synthetic-adoption', by: 'ai:synthetic-fixture', taken_at: '2001-01-01T00:00:00Z', key: 'synthetic-held-claim' };
const before = JSON.stringify(row).replace('"__large_integer__"', '9007199254740993');
const reason = 'Synthetic temporary guarded adoption fixture only';
const setup = [
  { sql: 'CREATE TEMP TABLE ws3_adoption_tasks(id text PRIMARY KEY,status text,taken_by text,taken_at text,details jsonb) ON COMMIT DROP' },
  { sql: 'CREATE TEMP TABLE ws3_adoption_users(id text PRIMARY KEY,live jsonb) ON COMMIT DROP' },
  { sql: 'CREATE TEMP TABLE ws3_adoption_recipes(recipe text PRIMARY KEY,definition jsonb,input_schema jsonb,source jsonb,kept_at timestamptz,title text,metadata jsonb) ON COMMIT DROP' },
  { sql: 'CREATE TEMP TABLE ws3_adoption_backups(id bigint GENERATED ALWAYS AS IDENTITY,recipe text,backed_up_at timestamptz,reason text,definition jsonb,row_before jsonb) ON COMMIT DROP' },
  { sql: 'CREATE TEMP TABLE ws3_adoption_history(position bigint GENERATED ALWAYS AS IDENTITY,txid xid8 NOT NULL DEFAULT pg_current_xact_id(),table_name text,op text,before jsonb,after jsonb) ON COMMIT DROP' },
  { sql: "CREATE FUNCTION pg_temp.ws3_adoption_clock() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.kept_at:='2001-01-02T00:00:00.654321+00:00'::timestamptz; RETURN NEW; END $$" },
  { sql: "CREATE FUNCTION pg_temp.ws3_adoption_history_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF current_setting('ws3.history_fixture')='missing' THEN RETURN NULL; END IF; INSERT INTO pg_temp.ws3_adoption_history(table_name,op,before,after) VALUES ('workflow_recipes','UPDATE',CASE WHEN current_setting('ws3.history_fixture')='wrong' THEN to_jsonb(OLD)||'{\"title\":\"not this original\"}'::jsonb ELSE to_jsonb(OLD) END,to_jsonb(NEW)); IF current_setting('ws3.history_fixture')='duplicate' THEN INSERT INTO pg_temp.ws3_adoption_history(table_name,op,before,after) VALUES ('workflow_recipes','UPDATE',to_jsonb(OLD),to_jsonb(NEW)); END IF; RETURN NULL; END $$" },
  // Exact production refresh predicate/body, changing only function and table namespaces to pg_temp.
  { sql: `CREATE FUNCTION pg_temp.ws3_adoption_refresh() RETURNS trigger LANGUAGE plpgsql AS $function$
declare
  read_at text := current_setting('recipes.read_kept_at', true);
begin
  if new.definition is not distinct from old.definition then
    return null;
  end if;
  perform set_config('recipes.read_kept_at', '', true);
  update pg_temp.ws3_adoption_recipes w
     set definition = jsonb_set(w.definition, '{uses}',
           (select jsonb_agg(case when u->>'id' = new.recipe then new.definition else u end order by o)
              from jsonb_array_elements(w.definition->'uses') with ordinality x(u, o)))
   where w.recipe <> new.recipe
     and jsonb_typeof(w.definition->'uses') = 'array'
     and exists (select 1 from jsonb_array_elements(w.definition->'uses') u
                  where u->>'id' = new.recipe and u is distinct from new.definition);
  perform set_config('recipes.read_kept_at', coalesce(read_at, ''), true);
  return null;
end $function$` },
  { sql: 'CREATE TRIGGER clock_before BEFORE UPDATE ON pg_temp.ws3_adoption_recipes FOR EACH ROW EXECUTE FUNCTION pg_temp.ws3_adoption_clock()' },
  { sql: 'CREATE TRIGGER history_after AFTER UPDATE ON pg_temp.ws3_adoption_recipes FOR EACH ROW EXECUTE FUNCTION pg_temp.ws3_adoption_history_fixture()' },
  { sql: 'CREATE TRIGGER refresh_after AFTER UPDATE OF definition ON pg_temp.ws3_adoption_recipes FOR EACH ROW EXECUTE FUNCTION pg_temp.ws3_adoption_refresh()' },
  { sql: 'INSERT INTO pg_temp.ws3_adoption_tasks VALUES ($1,$2,$3,$4,$5::jsonb)', params: [request.task_id, 'In progress', request.by, request.taken_at, JSON.stringify({ take_request: { key: request.key, taken_at: request.taken_at, signature: identity } })] },
  { sql: "INSERT INTO pg_temp.ws3_adoption_users VALUES ($1,jsonb_build_object('how','heartbeat','seen_at',clock_timestamp(),'minutes',5))", params: [request.by] },
  { sql: 'INSERT INTO pg_temp.ws3_adoption_recipes SELECT * FROM jsonb_populate_record(null::pg_temp.ws3_adoption_recipes,$1::jsonb)', params: [before] },
];
const variants = [
  { name: 'positive', expected: 'pass' },
  { name: 'missing-history', history: 'missing', expected: 'receipt-refusal' },
  { name: 'duplicate-history', history: 'duplicate', expected: 'receipt-refusal' },
  { name: 'wrong-history', history: 'wrong', expected: 'receipt-refusal' },
  { name: 'historical-exact-match-current-emission-disabled', history: 'missing', historical: true, expected: 'receipt-refusal' },
  { name: 'historical-exact-match-and-current-emission', historical: true, expected: 'pass' },
  { name: 'wrong-original-full-row', head: '0'.repeat(32), expected: 'claim-head-refusal' },
  { name: 'wrong-current-claim', key: 'not-the-held-claim', expected: 'claim-head-refusal' },
  { name: 'expired-heartbeat', beforeGuard: "UPDATE pg_temp.ws3_adoption_users SET live=jsonb_set(live,'{seen_at}',to_jsonb('2001-01-01T00:00:00Z'::text))", expected: 'claim-head-refusal' },
  { name: 'wrong-claim-signature', signature: '1f:' + '2'.repeat(64), expected: 'backup-refusal' },
  { name: 'stale-exact-read-token', token: '2001-01-01 00:00:00.123457+00', expected: 'backup-refusal' },
  { name: 'wrong-receipt-source', receiptSource: '{"not":"owner output"}', expected: 'receipt-refusal' },
  { name: 'embedding-recipe-would-refresh', embedding: true, expected: 'backup-refusal' },
  { name: 'schema-only-with-stale-embedding', embedding: true, schemaOnly: true, expected: 'pass' },
];
return { scope: 'Synthetic temporary PostgreSQL fixtures; no canonical rows or production claims', row, token, native_md5_needed: before,
  owner_mutation: mutation, schema_owner_mutation: schemaMutation,
  exact_production_source_sql: { lock: RECIPE_SCOPE_LOCK, guard: REVIEWED_CLAIM_GUARD, full_original: FULL_ORIGINAL, backup: BACK_UP_ORIGINAL, receipt: EXACT_RECEIPT },
  fixtures: variants.map(v => {
    const selectedMutation = v.schemaOnly ? schemaMutation : mutation;
    const receiptSchema = selectedMutation.params[5] === null ? selectedMutation.params[6] : selectedMutation.params[5];
    const statements = structuredClone(setup);
    const fullOriginalIndex = statements.length;
    statements.push({ sql: renamed(FULL_ORIGINAL), params: [row.recipe, request.task_id, reason] });
    statements.push({ sql: "SELECT set_config('ws3.history_fixture',$1,true)", params: [v.history ?? 'normal'] });
    if (v.historical) statements.push({
      sql: `INSERT INTO pg_temp.ws3_adoption_history(txid,table_name,op,before,after)
        SELECT '1'::xid8,'workflow_recipes','UPDATE',$1::jsonb,
          $1::jsonb || jsonb_build_object('definition',$2::jsonb,'source',$3::jsonb,
          'kept_at','2001-01-02T00:00:00.654321+00:00'::timestamptz)
        RETURNING txid::text AS historical_transaction_id,before,after`,
      params: [before, selectedMutation.params[0], selectedMutation.params[1]],
    });
    if (v.beforeGuard) statements.push({ sql: v.beforeGuard });
    if (v.embedding) statements.push({ sql: `INSERT INTO pg_temp.ws3_adoption_recipes(recipe,definition,input_schema,source,kept_at,title,metadata)
      SELECT 'workflow:embedding-fixture',jsonb_build_object('steps','[]'::jsonb,'edges','[]'::jsonb,
        'uses',jsonb_build_array(definition||jsonb_build_object('id',recipe))),input_schema,source,kept_at,'Embedding row stays',metadata
      FROM pg_temp.ws3_adoption_recipes WHERE recipe=$1`, params: [row.recipe] });
    if (v.embedding) statements.push({ sql: "CREATE TEMP TABLE ws3_adoption_embedding_before ON COMMIT DROP AS SELECT to_jsonb(w) AS original FROM pg_temp.ws3_adoption_recipes w WHERE recipe='workflow:embedding-fixture'" });
    const lockIndex = statements.length;
    statements.push({ sql: renamed(RECIPE_SCOPE_LOCK) });
    const guardIndex = statements.length;
    statements.push({ sql: renamed(REVIEWED_CLAIM_GUARD), params: [request.task_id, request.by, request.taken_at, v.key ?? request.key, row.recipe, v.head ?? 'ACTUAL_POSTGRES_ROW_MD5'] });
    statements.push({ sql: renamed(BACK_UP_ORIGINAL), params: [row.recipe, before, reason, request.task_id, 'ACTUAL_POSTGRES_ROW_MD5', v.token ?? token, v.signature ?? identity, selectedMutation.params[0]] });
    statements.push({ sql: renamed(selectedMutation.sql), params: structuredClone(selectedMutation.params) });
    statements.push({ sql: renamed(EXACT_RECEIPT), params: [row.recipe, before, selectedMutation.params[0], reason, v.receiptSource ?? selectedMutation.params[1], receiptSchema, null] });
    const embeddingReceiptIndex = v.schemaOnly ? statements.length : null;
    if (v.schemaOnly) statements.push({ sql: `SELECT 1/((count(*)=1 AND bool_and(to_jsonb(w)=b.original))::integer) AS verified_embedding_unchanged
      FROM pg_temp.ws3_adoption_recipes w CROSS JOIN pg_temp.ws3_adoption_embedding_before b WHERE w.recipe='workflow:embedding-fixture'` });
    const terminalIndex = statements.length;
    statements.push(structuredClone(TERMINAL_ROLLBACK));
    return { name: v.name, expected: v.expected, full_original_index: fullOriginalIndex,
      historical_exact_match_seeded: Boolean(v.historical), embedding_fixture: Boolean(v.embedding), schema_only: Boolean(v.schemaOnly), lock_index: lockIndex,
      guard_index: guardIndex, backup_index: guardIndex + 1, owner_index: guardIndex + 2, receipt_index: guardIndex + 3,
      embedding_receipt_index: embeddingReceiptIndex, terminal_index: terminalIndex,
      input: { database: 'trillion_x_pursuits_for_who_runs_it', statements, then: 'commit' } };
  }) };
}
