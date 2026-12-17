// Completion controls for the real speaker process and public output writer.
// The child writes disposable silent PCM; it never imports a speech model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { askSpeaker, personFromRows, say, speakSettings } from '../read-data/speak.mjs';

function fixture(t, mode) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'speech-completion-'));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  const child = path.join(root, 'child.mjs');
  const log = path.join(root, 'requests.jsonl');
  writeFileSync(child, `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const r = JSON.parse(readFileSync(0, 'utf8'));
const mode = process.argv[2], log = process.argv[3];
const bytes = Buffer.alloc(44 + 4800);
bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
bytes.writeUInt32LE(24000, 24); bytes.writeUInt32LE(48000, 28); bytes.writeUInt16LE(2, 32);
bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(4800, 40);
writeFileSync(r.say.out, bytes);
appendFileSync(log, JSON.stringify({out:r.say.out, takes:r.say.takes}) + '\\n');
console.log(JSON.stringify({ok:true, seconds:.1, sample_rate:24000, took_seconds:.01}));
if (mode === 'nonzero' || mode === 'fallback' && r.say.takes === 'reference') {
  console.error('private earlier diagnostic');
  console.error('speaker stopped after its answer');
  process.exitCode = 7;
}
if (mode === 'timeout') setInterval(() => {}, 1000);
`);
  const settings = speakSettings();
  settings.programs = [{id:'disposable-child', check:[process.execPath], run:[process.execPath,child,mode,log]}];
  settings.most_seconds = mode === 'timeout' ? 1 : 10;
  // The disposable child makes silent PCM and hears nothing, so no line here is ended on its last word (settings.ends).
  settings.ends = null;
  const reference = path.join(root, 'reference.wav');
  writeFileSync(reference, 'fixture reference is never passed to a model');
  const clone = settings.engines.find(x => x.takes === 'reference');
  const input = {text:'Completion control.', voice:'own-fixture', backend:clone.id,
    voices:[{id:'own-fixture',values:{chosen:'Chosen',engine:clone.id,label:'Fixture voice',reference,reference_text:'Fixture reference.'}}],
    computer:{'start-a-program':{program:process.execPath}}};
  return {root,log,settings,input,outputFolder:path.join(root,'declared'),
    requests:() => existsSync(log) ? readFileSync(log,'utf8').trim().split('\n').map(JSON.parse) : []};
}

test('a successful actual child keeps its bytes and removes only temporary scratch', async t => {
  const f = fixture(t,'good');
  const result = await say(f.input, {}, {settings:f.settings, outputFolder:f.outputFolder});
  assert.equal(result.files.length,1);
  assert.equal(result.files[0].bytes,4844);
  assert.equal(readFileSync(path.join(f.outputFolder,result.files[0].name)).subarray(0,4).toString(),'RIFF');
  assert.equal(f.requests().length,1);
  assert.equal(existsSync(f.requests()[0].out),false);
  assert.equal(JSON.stringify(result).includes(f.root),false);
});

test('valid JSON cannot hide a nonzero child exit; native completion fields and bounded diagnostic survive', async t => {
  const f = fixture(t,'nonzero');
  await assert.rejects(askSpeaker({say:{out:path.join(f.root,'direct.wav')}},{settings:f.settings}), error => {
    assert.equal(error.code,7);
    assert.equal(error.killed,false);
    assert.equal(error.signal,null);
    assert.equal(typeof error.cmd,'string');
    assert.equal(error.message,'speaker stopped after its answer');
    assert.equal(error.stack.includes('private earlier diagnostic'),false);
    assert.equal('stdout' in error,false);
    assert.equal('stderr' in error,false);
    return true;
  });
  assert.equal(f.requests().length,1,'the fixture printed its answer before exiting');
});

test('valid JSON cannot hide a child deadline; killed and signal remain observable', async t => {
  const f = fixture(t,'timeout');
  await assert.rejects(askSpeaker({say:{out:path.join(f.root,'direct.wav')}},{settings:f.settings}), error => {
    assert.equal(error.killed,true);
    assert.equal(error.signal,'SIGTERM');
    assert.equal(error.code,null);
    assert.equal(typeof error.cmd,'string');
    assert.equal('stdout' in error,false);
    assert.equal('stderr' in error,false);
    return true;
  });
  assert.equal(f.requests().length,1,'the fixture wrote its JSON answer before the deadline');
});

for (const mode of ['nonzero','timeout']) test(`the public producer publishes no output for a ${mode} child and cleans scratch`, async t => {
  const f = fixture(t,mode);
  await assert.rejects(say(f.input, {}, {settings:f.settings,outputFolder:f.outputFolder}), /No voice could be made/);
  assert.equal(existsSync(f.outputFolder),false);
  assert.equal(f.requests().length,1,'an explicit backend must not try a different voice');
  assert.equal(existsSync(f.requests()[0].out),false);
});

test('a missing program keeps the existing friendly ENOENT refusal', async t => {
  const f = fixture(t,'good');
  await assert.rejects(askSpeaker({say:{out:path.join(f.root,'direct.wav')}},
    {settings:f.settings,python:path.join(f.root,'missing-program')}), error => {
      assert.equal(error.message,f.settings.words.no_program);
      return true;
    });
  assert.equal(f.requests().length,0);
});

test('ordinary permitted fallback still tries the next voice after a real child failure', async t => {
  const f = fixture(t,'fallback');
  delete f.input.backend;
  const result = await say(f.input, {}, {settings:f.settings,outputFolder:f.outputFolder});
  assert.notEqual(result.voice.id,'own-fixture');
  assert.equal(result.passed_over.length,1);
  assert.equal(result.passed_over[0].voice,'own-fixture');
  assert.equal(result.passed_over[0].why,'speaker stopped after its answer');
  assert.deepEqual(f.requests().map(x=>x.takes),['reference','speaker']);
  assert.equal(result.files[0].bytes,4844);
  assert.equal(existsSync(f.requests()[0].out),false);
});
