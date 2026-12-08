import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { observeNativeTaskService } from '../checks/observe-native-task-service.mjs';

test('observer does not treat retired worker settings or resets as current', () => {
  const root = mkdtempSync(join(tmpdir(), 'retired-observer-'));
  try {
    const harness = join(root, 'tools/keep-and-wake-ai-sessions-on-this-computer/harness');
    const retired = join(root, '.trillion/take-open-work');
    const active = join(root, '.trillion/wake-sessions');
    for (const dir of [harness, retired, active]) mkdirSync(dir, {recursive:true});
    const put = (p,v) => writeFileSync(p, JSON.stringify(v));
    put(join(harness,'take-open-work.json'), {state_folder:'~/.trillion/take-open-work', ais:[]});
    put(join(harness,'wake-sessions.json'), {folder:'~/.trillion/wake-sessions',settings_file:'settings.json'});
    const old = join(retired,'take-open-work.computer.json');
    put(old, {chosen_ai:'codex',then_ai:['claude'],tasks_store:'obsolete-store',state_folder:'wrong'});
    put(join(retired,'resting.json'), {codex:'2030-01-01T00:00:00Z'});
    const before = readFileSync(old);
    const snapshot = {list_complete:true,programs:[{pid:123,command_complete:true,argv:['/usr/bin/node',join(harness,'wake-sessions.mjs')]}]};
    const observe = () => observeNativeTaskService({snapshot,personHome:root}).services[0].settings;
    let actual = observe();
    assert.equal(actual.status,'read');
    assert.equal(actual.chosen_ai,null);
    assert.deepEqual(actual.then_ai,[]);
    assert.equal(actual.tasks_store_credential_name,null);
    assert.equal(actual.resting,null);
    assert.equal(actual.files.computer,'retired');
    assert.equal(actual.files.resting,'retired');
    put(join(active,'settings.json'), {chosen_ai:'claude',then_ai:[],tasks_store:'current-store'});
    actual=observe();
    assert.equal(actual.chosen_ai,'claude');
    assert.equal(actual.tasks_store_credential_name,'current-store');
    assert.deepEqual(readFileSync(old),before);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
