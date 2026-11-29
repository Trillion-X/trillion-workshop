// The PostgreSQL pursuit reader settings, with caller-supplied test credentials.
const binding = (from, path, key) => ({ $kind: 'binding', select: { from, ...(key && { key }), path } });
const SQL_TOOL = 'tool:run-sql-in-my-database';
const LIST = String.raw`WITH part AS (SELECT $1::jsonb AS p),
conditions AS (
  SELECT r.recipe, r.definition, c.value AS c, c.ordinality AS n
  FROM workflow_recipes r CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.fires_when) = 'array' THEN r.fires_when ELSE '[]'::jsonb END) WITH ORDINALITY c),
judged AS (
  SELECT k.recipe, k.definition, k.c, k.n, k.c #>> '{condition,tree,combinator}' AS combinator, array_agg(m.misses) FILTER (WHERE m.misses IS NOT NULL) AS misses
  FROM conditions k
  LEFT JOIN LATERAL (
    SELECT CASE
      WHEN rule ->> 'kind' IS DISTINCT FROM 'rule' OR coalesce(rule ->> 'negate', 'false') <> 'false' OR field IS NULL OR path[1] = 'before' THEN false
      WHEN rule ->> 'operator' = 'is_any_of' AND field ->> 'kind' = 'choice' AND jsonb_typeof(rule #> '{params,values}') = 'array'
        THEN coalesce(jsonb_typeof(v), 'null') IN ('string', 'number', 'boolean', 'null') AND NOT rule #> '{params,values}' @> jsonb_build_array(coalesce(v, 'null'::jsonb))
      WHEN rule ->> 'operator' = 'has_any_of' AND field ->> 'kind' = 'tags' AND jsonb_typeof(rule #> '{params,values}') = 'array'
        THEN coalesce(jsonb_typeof(v), 'null') IN ('null', 'string')
          OR (jsonb_typeof(v) = 'array' AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v) e WHERE jsonb_typeof(e) <> 'string' OR rule #> '{params,values}' @> jsonb_build_array(e)))
      WHEN rule ->> 'operator' = 'is_not_empty' AND field ->> 'kind' IN ('text', 'tags', 'choice')
        THEN v IS NULL OR v IN ('null'::jsonb, '""'::jsonb, '[]'::jsonb)
      ELSE false END AS misses
    FROM jsonb_array_elements(CASE WHEN k.c #>> '{condition,tree,kind}' = 'group' AND coalesce(k.c #>> '{condition,tree,negate}', 'false') = 'false' AND jsonb_typeof(k.c #> '{condition,tree,rules}') = 'array' THEN k.c #> '{condition,tree,rules}' ELSE '[]'::jsonb END) rule
    LEFT JOIN LATERAL (SELECT f FROM jsonb_array_elements(CASE WHEN jsonb_typeof(k.c #> '{condition,fields}') = 'array' THEN k.c #> '{condition,fields}' ELSE '[]'::jsonb END) f WHERE f ->> 'id' = rule ->> 'field' LIMIT 1) fd(field) ON true
    CROSS JOIN LATERAL (SELECT ARRAY(SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(field -> 'path') = 'array' THEN field -> 'path' ELSE jsonb_build_array(field ->> 'id') END)) AS path) pa
    CROSS JOIN LATERAL (SELECT (SELECT p FROM part) #> pa.path AS v) va) m ON true
  GROUP BY k.recipe, k.definition, k.c, k.n),
can_hold AS (
  SELECT * FROM judged
  WHERE NOT ((combinator = 'and' AND true = ANY(coalesce(misses, '{}'))) OR (combinator = 'or' AND cardinality(coalesce(misses, '{}')) > 0 AND false <> ALL(misses))))
SELECT recipe AS id, jsonb_strip_nulls(jsonb_build_object('recipe', recipe,
  'fires_when', jsonb_agg(jsonb_strip_nulls(jsonb_build_object('label', c -> 'label', 'condition', c -> 'condition', 'made_by', c -> 'made_by', 'state', c -> 'state', 'weight', c -> 'weight', 'input', c -> 'input')) ORDER BY n),
  'kept_in', CASE WHEN jsonb_typeof(min(definition::text)::jsonb) = 'object' THEN  $2::text END)) AS value
FROM can_hold GROUP BY recipe ORDER BY recipe`;
const GET = String.raw`SELECT jsonb_build_object('id', recipe, 'name', coalesce(title, recipe), 'kind', 'workflow', 'is_active', true, 'version', 1) || definition AS definition, coalesce($2::jsonb, '{}'::jsonb) || jsonb_build_object('kept_in', jsonb_build_object('database', current_database())) AS input FROM workflow_recipes WHERE recipe = $1::text AND jsonb_typeof(definition) = 'object'`;

export function postgresWorkflowReader(credentialName) {
  return {
    id: credentialName,
    list: {
      tool: SQL_TOOL,
      input: { credential_name: credentialName, sql: LIST,
        params: [binding('steps', 'output.part', 'plan'), binding('loop', 'reader.id')] },
    },
    get: {
      tool: SQL_TOOL,
      input: { credential_name: credentialName, sql: GET,
        params: [binding('loop', 'chosen.workflow'), binding('loop', 'chosen.input')] },
    },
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
