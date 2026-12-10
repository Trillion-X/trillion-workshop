import test from 'node:test';
import assert from 'node:assert/strict';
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
    ['attempt',null],['fallback','conditional-executable'],['always',null],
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
