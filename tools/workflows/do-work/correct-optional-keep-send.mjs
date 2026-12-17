/**
 * Apply the reviewed DATA correction to the person's original keep-a-thing row.
 * Workflow rows are the source (read-data/workflow-rows.mjs); installing the
 * Workshop does not replace them. This file retains a reproducible, guarded
 * correction, not a second personal recipe snapshot or a runtime rewrite.
 *
 * Only the optional sender's empty-path branch changes. All original steps,
 * SQL, acceptance rules, inline uses, and unrelated edges are retained exactly.
 * A different native sender or route is refused for review. The write compares
 * both the definition and its source metadata, so a concurrent owner wins.
 */
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

export const CORRECTION=JSON.parse(fs.readFileSync(new URL('../corrections/keep-a-thing-skip-empty-send.json',import.meta.url),'utf8'));
const ordered=value=>Array.isArray(value)?value.map(ordered):value&&typeof value==='object'
  ?Object.fromEntries(Object.keys(value).sort().map(key=>[key,ordered(value[key])])):value;
const same=(a,b)=>JSON.stringify(ordered(a))===JSON.stringify(ordered(b));
export const hash=value=>createHash('sha256').update(JSON.stringify(ordered(value))).digest('hex');

export function correctedDefinition(before,rule=CORRECTION) {
  const definition=JSON.parse(JSON.stringify(before));
  if(!Array.isArray(definition.steps)||!Array.isArray(definition.edges))throw new Error('definition_shape_changed');
  const steps=new Map(definition.steps.map(step=>[step.id,step]));
  if(steps.size!==definition.steps.length||!steps.has('agency')||!steps.has('keep')||!steps.has('send'))throw new Error('steps_changed');
  if(hash(steps.get('send'))!==rule.sender_step_sha256)throw new Error('optional_sender_changed');
  const changedEdge={...rule.original_edge,to:rule.guard.id};
  if(steps.has(rule.guard.id)) {
    if(!same(steps.get(rule.guard.id),rule.guard)||
      definition.edges.filter(edge=>same(edge,changedEdge)).length!==1||
      rule.edges.some(wanted=>definition.edges.filter(edge=>same(edge,wanted)).length!==1)||
      definition.edges.some(edge=>same(edge,rule.original_edge)))throw new Error('existing_guard_changed');
    return {changed:false,definition};
  }
  const routes=definition.edges.filter(edge=>edge.to==='send');
  if(routes.length!==1||!same(routes[0],rule.original_edge))throw new Error('sender_route_changed');
  definition.edges=definition.edges.map(edge=>same(edge,rule.original_edge)?changedEdge:edge);
  definition.edges.push(...JSON.parse(JSON.stringify(rule.edges)));
  definition.steps.push(JSON.parse(JSON.stringify(rule.guard)));
  return {changed:true,definition};
}

export async function applyCorrection({database,by,rule=CORRECTION},{sqlRows}={}) {
  if(typeof database!=='string'||!database||typeof by!=='string'||!by)throw new Error('database_and_actor_required');
  sqlRows??= (await import('../read-data/workflow-rows.mjs')).sqlRows;
  const rows=(sql,params)=>sqlRows(sql,params,{setting:{database,command:'trillion',tries:4}});
  const found=rows('select recipe, definition, source, kept_at::text as read_kept_at from public.workflow_recipes where recipe=$1',[rule.recipe]);
  if(found.length!==1)throw new Error('original_recipe_missing');
  const before=found[0],fixed=correctedDefinition(before.definition,rule);
  if(!fixed.changed)return {recipe:rule.recipe,changed:false,definition_sha256:hash(fixed.definition)};
  const source={...(before.source??{}),optional_send_guard_correction:{
    source_path:'tools/workflows/corrections/keep-a-thing-skip-empty-send.json',by,
    why:rule.why,original_definition_sha256:hash(before.definition)}};
  // The write names when it read the recipe (recipes.read_kept_at), so refuse_stale_recipe_writes holds it to that read.
  if(typeof before.read_kept_at!=='string'||!before.read_kept_at)throw new Error('original_recipe_read_time_missing');
  const wrote=rows("update public.workflow_recipes set kept_at=set_config('recipes.read_kept_at', $6::text, true)::timestamptz,definition=$1::jsonb,source=$2::jsonb where recipe=$3 and definition=$4::jsonb and source is not distinct from $5::jsonb and kept_at=$6::timestamptz returning recipe",
    [JSON.stringify(fixed.definition),JSON.stringify(source),rule.recipe,JSON.stringify(before.definition),JSON.stringify(before.source),before.read_kept_at]);
  if(wrote.length!==1)throw new Error('original_recipe_changed');
  const read=rows('select recipe,definition,source from public.workflow_recipes where recipe=$1',[rule.recipe]);
  if(read.length!==1||!same(read[0].definition,fixed.definition)||!same(read[0].source,source))throw new Error('recipe_readback_differs');
  return {recipe:rule.recipe,changed:true,definition_sha256:hash(fixed.definition),read_back:true};
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const args=process.argv.slice(2);
  if(args.length!==4||args[0]!=='--database'||args[2]!=='--by') {
    process.stderr.write('Use --database THE_WORKFLOWS_DATABASE --by THE_ACTUAL_ACTOR.\n');process.exitCode=2;
  } else applyCorrection({database:args[1],by:args[3]}).then(answer=>process.stdout.write(JSON.stringify(answer)+'\n'),
    ()=>{process.stderr.write('The original recipe was not confirmed corrected; inspect its current row before retrying.\n');process.exitCode=1;});
}
