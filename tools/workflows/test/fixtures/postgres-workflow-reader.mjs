// The PostgreSQL pursuit reader settings, with caller-supplied test credentials.
import { readFileSync } from 'node:fs';

// How this reader reads a range of its database's change table for route-each-row-change (pages, then each page's rows).
const CHANGES = JSON.parse(readFileSync(new URL('./postgres-change-reader.json', import.meta.url), 'utf8'));
const binding = (from, path, key) => ({ $kind: 'binding', select: { from, ...(key && { key }), path } });
const SQL_TOOL = 'tool:run-sql-in-my-database';
// Every row with a condition, read once per router run (before its pages), its conditions without their reasons, and the
// reader's id as kept_in when the row holds a runnable definition: the chooser judges every change of the run against them.
const LIST = String.raw`SELECT r.recipe AS id, jsonb_strip_nulls(jsonb_build_object('recipe', r.recipe,
  'fires_when', (SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('label', c -> 'label', 'condition', c -> 'condition', 'made_by', c -> 'made_by',
      'state', c -> 'state', 'weight', c -> 'weight', 'input', c -> 'input', 'fold', c -> 'fold')) ORDER BY n)
    FROM jsonb_array_elements(r.fires_when) WITH ORDINALITY e(c, n)),
  'kept_in', CASE WHEN jsonb_typeof(r.definition) = 'object' THEN $1::text END)) AS value
FROM workflow_recipes r WHERE jsonb_typeof(r.fires_when) = 'array' AND jsonb_array_length(r.fires_when) > 0 ORDER BY r.recipe`;
const GET = String.raw`SELECT jsonb_build_object('id', recipe, 'name', coalesce(title, recipe), 'kind', 'workflow', 'is_active', true, 'version', 1) || definition AS definition, coalesce($2::jsonb, '{}'::jsonb) || jsonb_build_object('kept_in', jsonb_build_object('database', current_database())) AS input FROM workflow_recipes WHERE recipe = $1::text AND jsonb_typeof(definition) = 'object'`;

// `database` is the database the reader's rows are kept in (a database is held as <name>-connection): a row it chose is
// started by naming it, and the run reads the row there itself (route-each-row-change tells it; the fact never carries
// the row's body or input).
export function postgresWorkflowReader(credentialName) {
  return {
    id: credentialName,
    database: credentialName.replace(/-connection$/, ''),
    list: {
      tool: SQL_TOOL,
      input: { credential_name: credentialName, sql: LIST,
        params: [binding('loop', 'reader.id')] },
    },
    get: {
      tool: SQL_TOOL,
      input: { credential_name: credentialName, sql: GET,
        params: [binding('loop', 'chosen.workflow'), binding('loop', 'chosen.input')] },
    },
    changes: { read_with: credentialName, ...Object.fromEntries(['pages', 'rows'].map(name => [name, { ...CHANGES[name], input: { credential_name: credentialName, ...CHANGES[name].input } }])) },
  };
}

// A stand-in for the owner setting definition the deployed runner reads with the router.
export function withWorkflowReaders(recipe, readers) {
  const settings = {
    id: 'workflow:read-my-workflows',
    name: 'Read my workflows',
    kind: 'workflow',
    is_active: true,
    version: 1,
    steps: [{
      id: 'readers',
      kind: 'return',
      config: { value: { $kind: 'opaque-json', value: { readers } } },
    }],
    edges: [],
  };
  return { ...recipe, definition: { ...recipe.definition, uses: [...recipe.definition.uses, settings] } };
}
