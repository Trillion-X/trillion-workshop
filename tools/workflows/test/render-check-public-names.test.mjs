import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {correctedDefinition} from '../do-work/correct-checks-read-bindings.mjs';

const read=p=>JSON.parse(fs.readFileSync(new URL(p,import.meta.url),'utf8'));
const fixture=read('./fixtures/make-one-piece-checks-before-measured-spans.json');
const correction=read('../corrections/make-one-piece-checks-selects-public-render-check-names.json');
const before=fixture.definition,after=correctedDefinition(before,correction).definition;
const checkNames=definition=>{
  const text=definition.steps.find(s=>s.id==='checks').config.input.do;
  const part=text.split('- sound-and-picture-from-kept-assets')[1];
  const match=part.match(/with only ([^.]+?) on the version preview/);
  assert.ok(match,'the existing instruction names its exact render selection');
  return match[1].split(/, | and /);
};
const script=String.raw`
import ast,json,pathlib,sys,types
root=pathlib.Path(sys.argv[1]); given=json.load(sys.stdin)
pins_tree=ast.parse((root/'pins.py').read_text())
module_assignment=next(n for n in pins_tree.body if isinstance(n,ast.Assign) and any(isinstance(t,ast.Name) and t.id=='CHECK_MODULES' for t in n.targets))
modules=ast.literal_eval(module_assignment.value)
report_tree=ast.parse((root/'report.py').read_text())
order_assignment=next(n for n in report_tree.body if isinstance(n,ast.Assign) and any(isinstance(t,ast.Name) and t.id=='CHECK_ORDER' for t in n.targets))
ns={'CHECK_MODULES':modules};exec(compile(ast.Module(body=[order_assignment],type_ignores=[]),str(root/'report.py'),'exec'),ns)
imports=[]
ns['pins']=types.SimpleNamespace(CHECK_MODULES=modules)
ns['importlib']=types.SimpleNamespace(import_module=lambda name: imports.append(name) or name)
selector=next(n for n in ast.parse((root/'cli.py').read_text()).body if isinstance(n,ast.FunctionDef) and n.name=='_checks')
exec(compile(ast.Module(body=[selector],type_ignores=[]),str(root/'cli.py'),'exec'),ns)
selected=ns['_checks'](set(given))
print(json.dumps({'requested':given,'selected':list(selected),'omitted':sorted(set(given)-set(selected)),'imports':imports,'known':list(modules)}))
`;
function select(names){
  const directory=fileURLToPath(new URL('../../check-a-rendered-video/do-work/rendercheck/',import.meta.url));
  const result=spawnSync('python3',['-I','-B','-c',script,directory],{input:JSON.stringify(names),encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);
}

test('observed instruction reproduces four omitted public check selections without media execution',()=>{
  const result=select(checkNames(before));
  assert.equal(result.requested.length,13);assert.equal(result.selected.length,9);
  assert.deepEqual(result.omitted,['motion_blur','sound_balance','sound_harsh','text_size']);
});

test('both corrected instructions select all thirteen existing producer keys',()=>{
  for(const id of ['checks','checks#again']){
    const changed=structuredClone(after);changed.steps.find(s=>s.id==='checks').config.input.do=after.steps.find(s=>s.id===id).config.input.do;
    const result=select(checkNames(changed));assert.equal(result.selected.length,13);assert.deepEqual(result.omitted,[]);
    assert.ok(result.imports.includes('rendercheck.checks.motion_blur'));
    assert.ok(result.imports.includes('rendercheck.checks.sound_balance'));
    assert.ok(result.imports.includes('rendercheck.checks.sound_harsh'));
    assert.ok(result.imports.includes('rendercheck.checks.text_size'));
  }
});

test('correction preserves every non-selection byte, schema, result writer, edge, review and threshold',()=>{
  const restored=structuredClone(after);
  for(const change of correction.steps){
    assert.equal(change.changes.length,1);assert.deepEqual(change.changes[0].path,['config','input','do']);
    const target=restored.steps.find(s=>s.id===change.step);
    const original=before.steps.find(s=>s.id===change.step);
    assert.equal(target.config.input.do.replace('only cue, tempo, motion-blur, jitter, text-size, dwell, broll, zoom, camera, sound-balance, sound-harsh, variety and devices','only cue, tempo, motion_blur, jitter, text_size, dwell, broll, zoom, camera, sound_balance, sound_harsh, variety and devices'),original.config.input.do);
    target.config.input.do=original.config.input.do;
  }
  assert.deepEqual(restored,before);
});

test('exact step guards refuse concurrent edits and replay is unchanged',()=>{
  assert.equal(correctedDefinition(after,correction).changed,false);
  for(const id of ['checks','checks#again']){
    const changed=structuredClone(before);changed.steps.find(s=>s.id===id).config.input.do+=' Another worker changed this step.';
    const held=structuredClone(changed);assert.throws(()=>correctedDefinition(changed,correction),/step_changed/);assert.deepEqual(changed,held);
  }
  const unrelated=structuredClone(before);unrelated.steps.find(s=>s.id==='checks#verdicts').config.concurrent_fixture='preserved';
  assert.equal(correctedDefinition(unrelated,correction).definition.steps.find(s=>s.id==='checks#verdicts').config.concurrent_fixture,'preserved');
});

test('single public check and deliberately unknown fixture demonstrate selection scope, not measurement',()=>{
  const result=select(['motion-blur','fixture-check-does-not-exist']);
  assert.deepEqual(result.selected,['motion-blur']);assert.deepEqual(result.omitted,['fixture-check-does-not-exist']);
});
