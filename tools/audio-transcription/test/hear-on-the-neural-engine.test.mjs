// do-work/hear-on-the-neural-engine: the package pins FluidAudio and listens on this computer only (always checked), and
// a built server answers the OpenAI transcription shape (checked when HEAR_ON_THE_NEURAL_ENGINE_BIN names the built
// program, since building it downloads FluidAudio and the Parakeet model).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const folder = fileURLToPath(new URL('../do-work/hear-on-the-neural-engine/', import.meta.url));

test('the package pins one FluidAudio release and the server binds 127.0.0.1 only', () => {
  const manifest = readFileSync(`${folder}Package.swift`, 'utf8');
  assert.match(manifest, /FluidAudio\.git", exact: "0\.18\.7"/);
  const source = readFileSync(`${folder}Sources/hear-on-the-neural-engine/main.swift`, 'utf8');
  assert.match(source, /inet_addr\("127\.0\.0\.1"\)/);
  assert.doesNotMatch(source, /INADDR_ANY|0\.0\.0\.0/);
});

function tone(seconds) {
  const rate = 16000, n = rate * seconds, data = Buffer.alloc(44 + n * 2);
  data.write('RIFF', 0); data.writeUInt32LE(36 + n * 2, 4); data.write('WAVEfmt ', 8); data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22); data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write('data', 36); data.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 440 * i / rate)), 44 + i * 2);
  return data;
}

const bin = process.env.HEAR_ON_THE_NEURAL_ENGINE_BIN;
test('a built server answers GET and a multipart transcription with {text}', { skip: !bin && 'set HEAR_ON_THE_NEURAL_ENGINE_BIN to the built program' }, async () => {
  const port = 8191;
  const child = spawn(bin, ['--port', String(port)], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise((resolve, reject) => {
      child.on('exit', code => reject(new Error(`server exited ${code}`)));
      child.stdout.on('data', chunk => { if (String(chunk).includes('listening')) resolve(); });
    });
    const status = await (await fetch(`http://127.0.0.1:${port}/`)).json();
    assert.equal(status.status, 'ok');
    const form = new FormData();
    form.append('file', new Blob([tone(2)], { type: 'audio/wav' }), 'tone.wav');
    form.append('model', 'any');
    const answer = await fetch(`http://127.0.0.1:${port}/v1/audio/transcriptions`, { method: 'POST', body: form });
    assert.equal(answer.status, 200);
    assert.equal(typeof (await answer.json()).text, 'string');
    assert.equal((await fetch(`http://127.0.0.1:${port}/v1/audio/transcriptions`, { method: 'POST', body: 'x' })).status, 400);
  } finally {
    child.removeAllListeners('exit');
    child.kill();
  }
});
