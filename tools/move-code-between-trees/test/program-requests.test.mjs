import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { programRequestsIn, requestsIn } from '../read-data/imports.mjs';

const observed = source => programRequestsIn(source).map(({name, how, deferred}) => ({name, how, deferred}));
test('reads literal native programs from the existing source parser, including aliases and namespace calls', () => {
  assert.deepEqual(observed(`import { execFileSync as run } from 'node:child_process';
    import * as cp from 'child_process';
    run('ffprobe', ['-version'], { encoding: 'utf8' });
    cp.spawnSync('ffmpeg', [], { shell: false });
    // run('not-a-request');
    const text = "run('also-not-a-request')";
    const other = { spawnSync() {} }; other.spawnSync('unrelated');`),
    [{name:'ffprobe',how:'execFileSync',deferred:null},{name:'ffmpeg',how:'spawnSync',deferred:null}]);
});
test('computed, shell, ambiguous options, and shadowed calls do not become literal requirements', () => {
  assert.deepEqual(observed(`import { spawn, exec, execFileSync } from 'node:child_process';
    spawn(chosen, []); exec('echo hello');
    execFileSync('x', [], { shell: true });
    execFileSync('y', [], options);
    function f(spawn) { spawn('local', []); }`),
    [{name:null,how:'spawn',deferred:'shadowed-binding'},{name:null,how:'exec',deferred:'shell-or-options'},
     {name:null,how:'execFileSync',deferred:'shell-or-options'},{name:null,how:'execFileSync',deferred:'shell-or-options'},
     {name:null,how:'spawn',deferred:'shadowed-binding'}]);
});
test('ordinary module requests still use the same parser', () => {
  assert.equal(requestsIn("import './next.mjs';")[0].specifier, './next.mjs');
  assert.deepEqual(observed("const spawn = () => {}; spawn('not-child-process');"), []);
});

test('literal names in explicit branches remain provenance, not eager requirements', () => {
  const source = `import { spawnSync as run } from 'node:child_process';
    if (flag) run('left', []); else run('right', []);
    flag && run('short-circuit', []);
    flag ? run('yes', []) : run('no', []);
    for (const item of list) run('loop', []);
    try { run('attempt', []); } catch { run('fallback', []); }
    run('always', []);`;
  assert.deepEqual(observed(source).map(({name,deferred})=>[name,deferred]),[
    ['left','conditional-executable'],['right','conditional-executable'],
    ['short-circuit','conditional-executable'],['yes','conditional-executable'],
    ['no','conditional-executable'],['loop','conditional-executable'],
    ['attempt','conditional-executable'],['fallback','conditional-executable'],['always',null],
  ]);
});

test('loading a module does not run its unused functions, callbacks or instance initializers', () => {
  const source = `import { spawnSync as run } from 'node:child_process';
    export function unused() { run('unused', []); }
    export function defaults(x = run('default', [])) {}
    const callback = () => run('callback', []);
    class Worker { value = run('instance', []); method() { run('method', []); } static value = run('static', []); }
    run('top', []);`;
  assert.deepEqual(observed(source).map(({name,deferred})=>[name,deferred]),[
    ['unused','conditional-executable'],['default','conditional-executable'],
    ['callback','conditional-executable'],['instance','conditional-executable'],
    ['method','conditional-executable'],['static',null],['top',null],
  ]);
});

test('explicit CommonJS source yields precise executable references through immutable named bindings', () => {
  const source = `const { spawn: run, execFileSync } = require('node:child_process');
    const spawnSync = require('child_process').spawnSync;
    run('ffmpeg', []);
    execFileSync('ffprobe', [], { shell: false });
    spawnSync('node', []);
    require('node:child_process').execFileSync('python3', []);
    function unused() { run('unused', []); }`;
  assert.deepEqual(programRequestsIn(source, { commonJS: true }).map(({name,how,deferred})=>[name,how,deferred]), [
    ['ffmpeg','spawn',null], ['ffprobe','execFileSync',null], ['node','spawnSync',null],
    ['python3','execFileSync',null], ['unused','spawn','conditional-executable'],
  ]);
  assert.deepEqual(programRequestsIn(source), []);
});
test('CommonJS projection cannot infer a native program from a replaced require or an ambiguous binding', () => {
  const opts = { commonJS: true };
  for (const source of [
    "const require = fake; const { spawn } = require('child_process'); spawn('not-real', []);",
    "require = fake; require('child_process').spawn('not-real', []);",
    "const { spawn = fake } = require('child_process'); spawn('not-real', []);",
    "let spawn = require('child_process').spawn; spawn('not-real', []);",
    "const spawn = require(chosen).spawn; spawn('not-real', []);",
    "function run(require) { require('child_process').spawn('not-real', []); }",
    "const { spawn } = require('child_process'); function local(spawn) { spawn('not-real', []); } spawn('ambiguous', []);",
  ]) {
    assert.equal(programRequestsIn(source, opts).some(r => r.name && !r.deferred), false, source);
  }
});

test('a caught executable failure must not become a prerequisite of its own fallback', () => {
  const source = `import { execFileSync as run } from 'node:child_process';
    try { run('preferred', []); } catch { run('fallback', []); }
    try { run('required', []); } finally { run('cleanup', []); }
    run('after', []);`;
  assert.deepEqual(observed(source).map(({name,deferred})=>[name,deferred]), [
    ['preferred','conditional-executable'], ['fallback','conditional-executable'],
    ['required',null], ['cleanup',null], ['after',null],
  ]);
});

test('writes through child_process bindings cannot be projected as proven executable requests', () => {
  for (const source of [
    "import cp from 'node:child_process'; cp.spawnSync = fake; cp.spawnSync('not-proven', []);",
    "import cp from 'node:child_process'; cp[key] = fake; cp.spawnSync('not-proven', []);",
    "import cp from 'node:child_process'; delete cp.spawnSync; cp.spawnSync('not-proven', []);",
    "import cp from 'node:child_process'; ({value: cp.spawnSync} = replacement); cp.spawnSync('not-proven', []);",
    "import cp from 'node:child_process'; for (cp.spawnSync of replacements) {} cp.spawnSync('not-proven', []);",
  ]) {
    assert.deepEqual(observed(source), [{name:null,how:'spawnSync',deferred:'shadowed-binding'}], source);
  }
  assert.deepEqual(observed("import cp from 'node:child_process'; cp.spawnSync('real', []);"),
    [{name:'real',how:'spawnSync',deferred:null}]);
});

test('skipped switch tests and do-while conditions remain deferred', () => {
  const source = `import { execFileSync as run } from 'node:child_process';
    switch (1) {
      case 1: break;
      case run('trillion-test-unreachable-switch-program', []): break;
    }
    do { break; } while (run('trillion-test-unreachable-loop-program', []));`;
  assert.deepEqual(observed(source).map(({name,deferred})=>[name,deferred]), [
    ['trillion-test-unreachable-switch-program','conditional-executable'],
    ['trillion-test-unreachable-loop-program','conditional-executable'],
  ]);
  // Real Node execution succeeds without either executable present.
  execFileSync(process.execPath, ['--input-type=module', '-e', source]);
  assert.deepEqual(observed(`import { execFileSync as run } from 'node:child_process';
    switch (run('discriminant', [])) { default: break; }
    while (run('first-condition', [])) { break; }`).map(({name,deferred})=>[name,deferred]), [
    ['discriminant',null], ['first-condition',null],
  ]);
});


test('destructuring defaults retain conditional executable provenance', () => {
  const source = `import { execFileSync as run } from 'node:child_process';
    const { value = run('trillion-test-unreachable-object-default', []) } = {value: 1};
    const [item = run('trillion-test-unreachable-array-default', [])] = [2];
    let target; ({ target = run('trillion-test-unreachable-assignment-default', []) } = {target: 3});
    if (value + item + target !== 6) throw new Error('unexpected defaults');`;
  assert.deepEqual(observed(source).map(({name,deferred})=>[name,deferred]), [
    ['trillion-test-unreachable-object-default','conditional-executable'],
    ['trillion-test-unreachable-array-default','conditional-executable'],
    ['trillion-test-unreachable-assignment-default','conditional-executable'],
  ]);
  execFileSync(process.execPath, ['--input-type=module', '-e', source]);
  assert.deepEqual(observed(`import { execFileSync as run } from 'node:child_process';
    const { value = run('default', []) } = JSON.parse(run('input', []));`).map(({name,deferred})=>[name,deferred]), [
    ['default','conditional-executable'], ['input',null],
  ]);
});

test('empty iteration never evaluates its executable assignment target', () => {
  const source = `import { execFileSync as run } from 'node:child_process';
    const target = {};
    for (target[run('trillion-test-unreachable-of-target', [])] of []) {}
    for (target[run('trillion-test-unreachable-in-target', [])] in {}) {}
    for await (target[run('trillion-test-unreachable-await-target', [])] of []) {}
    if (Object.keys(target).length) throw new Error('unexpected iteration');`;
  assert.deepEqual(observed(source).map(({name,deferred})=>[name,deferred]), [
    ['trillion-test-unreachable-of-target','conditional-executable'],
    ['trillion-test-unreachable-in-target','conditional-executable'],
    ['trillion-test-unreachable-await-target','conditional-executable'],
  ]);
  execFileSync(process.execPath, ['--input-type=module','-e',source]);
  assert.deepEqual(observed(`import { execFileSync as run } from 'node:child_process';
    const target = {};
    for (target[run('target', [])] of JSON.parse(run('iterable', []))) {}
    for (let i = run('initializer', []); false;) {}`).map(({name,deferred})=>[name,deferred]), [
    ['target','conditional-executable'], ['iterable',null], ['initializer',null],
  ]);
});
