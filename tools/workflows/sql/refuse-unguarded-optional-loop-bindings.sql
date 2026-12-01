-- Applied to the account's own workflow database at 6 AM CST Dec 1 2026. A loop step that reads a field of its item which the recipe's input_schema marks optional, without omit_if_missing, fails the run on every firing for an item without it (workflow:check-my-code-against-my-rules, hourly, from Nov 28). A write that ADDS such a binding is refused; rows that already had one stay editable (workflow:run-statements-in-order, workflow:check-every-computer-from-outside are findings).
CREATE OR REPLACE FUNCTION unguarded_optional_loop_bindings(def jsonb, schema jsonb) RETURNS text[] LANGUAGE plpgsql IMMUTABLE AS $f$
DECLARE
  lp record; b jsonb; found text[] := '{}'; src text; item text; field text; items_schema jsonb; req jsonb; used jsonb;
BEGIN
  IF def IS NULL OR schema IS NULL OR jsonb_typeof(def->'steps') <> 'array' THEN RETURN found; END IF;
  FOR lp IN SELECT s->'config' AS c FROM jsonb_array_elements(def->'steps') s WHERE s->>'kind' = 'loop' LOOP
    src := lp.c #>> '{source,select,path}'; item := lp.c->>'item_var';
    CONTINUE WHEN lp.c #>> '{source,select,from}' IS DISTINCT FROM 'input' OR src IS NULL OR item IS NULL;
    items_schema := schema #> ARRAY['properties', src, 'items'];
    CONTINUE WHEN items_schema IS NULL OR jsonb_typeof(items_schema->'properties') <> 'object';
    req := coalesce(items_schema->'required', '[]'::jsonb);
    SELECT u INTO used FROM jsonb_array_elements(coalesce(def->'uses', '[]'::jsonb)) u WHERE u->>'id' = lp.c->>'definition_id' LIMIT 1;
    CONTINUE WHEN used IS NULL;
    FOR b IN SELECT v FROM jsonb_path_query(used->'steps', 'strict $.**') v
             WHERE jsonb_typeof(v) = 'object' AND v->>'$kind' = 'binding' AND v #>> '{select,from}' = 'loop' LOOP
      CONTINUE WHEN coalesce((b->>'omit_if_missing')::boolean, false) OR (b #>> '{select,path}') NOT LIKE item || '.%';
      field := split_part(b #>> '{select,path}', '.', 2);
      IF items_schema->'properties' ? field AND NOT req ? field THEN found := found || (item || '.' || field); END IF;
    END LOOP;
  END LOOP;
  RETURN found;
END $f$;

-- the trigger: BEFORE INSERT OR UPDATE OF definition, input_schema ON workflow_recipes, function refuse_unguarded_optional_loop_bindings(): raises check_violation for each binding in unguarded_optional_loop_bindings(NEW) not in unguarded_optional_loop_bindings(OLD).
