import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const pure = new URL('../read-data/recipe-definition.mjs', import.meta.url).href;
const managed = new URL('../read-data/workflows.mjs', import.meta.url).href;
const refusingManagedImports = String.raw`import {registerHooks} from 'node:module';
registerHooks({resolve(specifier, context, next) {
  let target; try { target = new URL(specifier, context.parentURL).href; } catch { target = specifier; }
  if (/\/tools\/(?:keep-and-wake-ai-sessions-on-this-computer|ui|ai-tool-catalog)\//.test(target)
      || /\/shared-code\/src\/(?:typed-operation-contract|workflow-step-versions)\.mjs$/.test(target)) {
    throw Error('Managed service dependency: ' + target);
  }
  return next(specifier, context);
}});`;

test('the real recipe converter and validator run without managed service imports', () => {
  const script = refusingManagedImports + `
    const {definitionOf,recipeProblems,pinProblems,RUN_ACTOR}=await import(${JSON.stringify(pure)});
    const recipe={id:'workflow:independent-conversion',job:'Read an explicitly supplied answer',steps:[
      {id:'answer',do:'Give the answer.',submit:{type:'object'},checks:[]}
    ]};
    console.log(JSON.stringify({problems:recipeProblems(recipe),definition:definitionOf(recipe),actor:RUN_ACTOR,
      missingPin:pinProblems(undefined,'pin'),badPin:pinProblems({version:'wrong',fields:{}},'pin')}));`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {encoding:'utf8'});
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.missingPin, []);
  assert.equal(result.badPin.length, 1);
  assert.equal(result.definition.steps[0].id, 'answer');
  assert.deepEqual(result.definition.steps[0].config.name, result.actor);
  assert.deepEqual(result.actor, {$kind:'binding',select:{from:'context',path:'actor.user_id'}});
});

test('the boundary probe detects the original managed import graph', () => {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', refusingManagedImports +
    `await import(${JSON.stringify(managed)});`], {encoding:'utf8'});
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Managed service dependency:/);
});

test('a supplied invocation may bind its method and input without becoming an actor prompt', async () => {
  const {recipeProblems} = await import(pure);
  const name={$kind:'binding',select:{from:'input',path:'call.method'}};
  const input={$kind:'binding',select:{from:'input',path:'call.input'}};
  const recipe=input=>({id:'workflow:supplied-call',job:'Run a supplied invocation',definition:{steps:[{id:'call',kind:'ask',config:{name,input}}],edges:[]}});
  assert.deepEqual(recipeProblems(recipe(input)), []);
  assert.match(recipeProblems(recipe({})).join('\n'), /must say what is done/);
});
