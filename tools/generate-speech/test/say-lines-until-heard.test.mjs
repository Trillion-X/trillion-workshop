// say-lines-until-heard.mjs: a line is kept from the first take heard as written, said again while it is not, and refused
// after takes_max; nothing reaches a speech model or whisper here (say and hear are stand-ins).
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cloneModelOf, sayUntilHeard } from '../do-work/say-lines-until-heard.mjs';

const ROW = { clone_model: 'mlx-community/chatterbox-turbo-8bit' };

function stand(heardOnTake) {
  const asked = [];
  const models = [];
  const say = async ({ lines, out_folder, clone_model }) => {
    asked.push(lines.map(l => l.line));
    models.push(clone_model);
    const { mkdirSync } = await import('node:fs');
    mkdirSync(out_folder, { recursive: true });
    return { said: lines.map(l => { const out = path.join(out_folder, `${l.line}.wav`); writeFileSync(out, 'RIFF'); return { line: l.line, text: l.text, out, file: `1f:${l.line}` }; }) };
  };
  const hear = ({ take }) => {
    const n = Number(path.basename(path.dirname(take)).split('-')[1]);
    const line = path.basename(take, '.wav');
    const ok = heardOnTake[line] === n;
    return { heard: { whole: ok ? 'as written' : 'otherwise' }, matches: { whole: ok }, heard_as_written: ok };
  };
  return { say, hear, asked, models };
}

test('keeps the first take heard as written and says only the unheard lines again', async () => {
  const out = mkdtempSync(path.join(tmpdir(), 'heard-'));
  try {
    const s = stand({ b2: 1, b8: 3 });
    const r = await sayUntilHeard({ lines: [{ line: 'b2', text: 'x' }, { line: 'b8', text: 'y' }], out_folder: out, takes_max: 3, settings: ROW }, s);
    assert.deepEqual(s.asked, [['b2', 'b8'], ['b8'], ['b8']]);
    assert.deepEqual(s.models, Array(3).fill(ROW.clone_model), 'every take is said with the model the row names');
    assert.deepEqual(r.said.map(x => [x.line, x.take, x.takes]), [['b2', 1, 1], ['b8', 3, 3]]);
    assert.equal(r.refused.length, 0);
    assert.ok(existsSync(path.join(out, 'b8.wav')));
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('refuses a line no take matches and keeps no file for it', async () => {
  const out = mkdtempSync(path.join(tmpdir(), 'heard-'));
  try {
    const r = await sayUntilHeard({ lines: [{ line: 'b8', text: 'y' }], out_folder: out, takes_max: 2, settings: ROW }, stand({}));
    assert.equal(r.said.length, 0);
    assert.deepEqual(r.refused.map(x => [x.line, x.tries.length]), [['b8', 2]]);
    assert.ok(!existsSync(path.join(out, 'b8.wav')));
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('a request with no clone model in the person\'s settings row is refused by name, and nothing is said', async () => {
  const out = mkdtempSync(path.join(tmpdir(), 'heard-'));
  try {
    const s = stand({ b2: 1 });
    for (const missing of [{}, { settings: {} }, { settings: { clone_model: '' } }, { settings: { clone_model: 7 } }, { settings_file: path.join(out, 'nope.json') }]) {
      await assert.rejects(sayUntilHeard({ lines: [{ line: 'b2', text: 'x' }], out_folder: out, ...missing }, s), /clone_model|settings_file/);
    }
    assert.deepEqual(s.asked, []);
    const file = path.join(out, 'row.json');
    writeFileSync(file, JSON.stringify({ clone_model: 'mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit' }));
    assert.equal(cloneModelOf({ settings_file: file }), 'mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit');
    assert.equal(cloneModelOf({ settings: ROW }), 'mlx-community/chatterbox-turbo-8bit');
  } finally { rmSync(out, { recursive: true, force: true }); }
});
