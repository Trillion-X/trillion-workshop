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
