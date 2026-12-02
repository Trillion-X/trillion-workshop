// say-lines-until-heard.mjs: a line is kept from the first take heard as written, said again while it is not, and refused
// after takes_max; nothing reaches a speech model or whisper here (say and hear are stand-ins).
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sayUntilHeard } from '../do-work/say-lines-until-heard.mjs';

function stand(heardOnTake) {
  const asked = [];
  const say = async ({ lines, out_folder }) => {
    asked.push(lines.map(l => l.line));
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
  return { say, hear, asked };
}

test('keeps the first take heard as written and says only the unheard lines again', async () => {
  const out = mkdtempSync(path.join(tmpdir(), 'heard-'));
  try {
    const s = stand({ b2: 1, b8: 3 });
    const r = await sayUntilHeard({ lines: [{ line: 'b2', text: 'x' }, { line: 'b8', text: 'y' }], out_folder: out, takes_max: 3 }, s);
    assert.deepEqual(s.asked, [['b2', 'b8'], ['b8'], ['b8']]);
    assert.deepEqual(r.said.map(x => [x.line, x.take, x.takes]), [['b2', 1, 1], ['b8', 3, 3]]);
    assert.equal(r.refused.length, 0);
    assert.ok(existsSync(path.join(out, 'b8.wav')));
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('refuses a line no take matches and keeps no file for it', async () => {
  const out = mkdtempSync(path.join(tmpdir(), 'heard-'));
  try {
    const r = await sayUntilHeard({ lines: [{ line: 'b8', text: 'y' }], out_folder: out, takes_max: 2 }, stand({}));
    assert.equal(r.said.length, 0);
    assert.deepEqual(r.refused.map(x => [x.line, x.tries.length]), [['b8', 2]]);
    assert.ok(!existsSync(path.join(out, 'b8.wav')));
  } finally { rmSync(out, { recursive: true, force: true }); }
});
