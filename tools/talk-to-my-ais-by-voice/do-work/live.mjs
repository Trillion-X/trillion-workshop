#!/usr/bin/env node
// tools/talk-to-my-ais-by-voice/do-work/live.mjs
//
// Purpose
//   The voice loop of this tool as one running piece: it listens to the microphone, cuts out each thing the person says,
//   gives it to talk() (do-work/talk.mjs, which returns the AI's answer as a sound file and plays nothing), PLAYS that
//   sound, and while it plays watches the microphone (do-work/barge-in.mjs): when the person starts speaking, playback
//   stops at once and what they are saying is taken as the next piece, so they never wait for a reply to end. talk()
//   stays one turn that returns a file; playback and barge-in live here, where the reply is actually played.
//     node tools/talk-to-my-ais-by-voice/do-work/live.mjs REQUEST.json [--turns N]
//   REQUEST: the same as talk()'s (ais, output, hear_url, speak_url, wait_seconds, last) without `audio`, which this loop
//   makes from the microphone; `mic_argv` and `sink_argv` may name another microphone or speaker than the settings.
//   It prints one line per turn { turn, heard, to, reply, interrupted, chunks_played, heard_piece_ms, times } or { turn, error }.
//
// Non-negotiable invariants
//   1. Every number and program is DATA in read-data/talk.json (`barge_in`, `live`); this file names no device, program,
//      AI, voice or language. The reply's sound is turned into raw samples by the program `live.decode.argv` names.
//   2. One microphone stream is shared by listening and by watching during playback, so no sound falls between the two:
//      what barge-in heard before it decided (from `barge_in.preroll_chunks` before the first loud chunk) is the start of
//      the next piece, and listening goes on from the very next chunk.
//   3. A piece ends after `live.end_quiet_chunks` quiet chunks, or at `live.max_utterance_chunks`; it starts when
//      `barge_in.onset_chunks` loud chunks come in a row (the same watcher and the same assumption as barge-in: the person
//      hears the reply on headphones or through echo cancelling, or the reply's own sound is an onset).
//   4. The person's words are given to talk() as heard and never rewritten (talk.mjs invariant 4); a turn that fails says
//      so and the loop listens on.
//   5. Nothing opens a live microphone or a loudspeaker unless the programs in the settings or the request do it.
//
// AI Assistant Directive:
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it. Maintain and extend this detail.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SETTINGS, chunksFromProgram, chunksOf, makeOnsetWatcher, playUntilSpoken, sinkFromProgram } from './barge-in.mjs';
import { talk } from './talk.mjs';

/** One mono 16-bit sound as a WAV file's bytes. Pure. */
export function wavOf(pcm, sampleRate) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** A sound file as raw samples at the settings' sample rate, made by the program `live.decode.argv` names. */
export function decodeSound(file, settings = SETTINGS) {
  const argv = settings.live.decode.argv.map(part => part.replaceAll('{file}', file));
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'ignore'] });
    const parts = [];
    child.stdout.on('data', piece => parts.push(piece));
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve(Buffer.concat(parts)) : reject(new Error(`${argv[0]} ended with ${code} on ${file}`))));
  });
}

/**
 * The next thing the person says: chunks from `mic`, starting with `first` (what barge-in already heard of it). Starts at
 * `onset_chunks` loud chunks in a row, keeps `preroll_chunks` before them, ends after `end_quiet_chunks` quiet ones.
 * Answers the raw samples, or null when the microphone ends before anything was said.
 */
export async function collectUtterance(mic, watcher, settings = SETTINGS, first = []) {
  const { onset_chunks: onsetChunks, preroll_chunks: preroll } = settings.barge_in;
  const { end_quiet_chunks: endQuiet, max_utterance_chunks: most } = settings.live;
  const kept = [...first];
  let started = first.length > 0;
  let run = 0;
  let quiet = 0;
  for (;;) {
    const next = await mic.next();
    if (next.done) return started ? Buffer.concat(kept) : null;
    const { loud } = watcher.push(next.value);
    kept.push(next.value);
    if (!started) {
      run = loud ? run + 1 : 0;
      if (run >= onsetChunks) started = true;
      else if (kept.length > preroll + run) kept.shift();
      continue;
    }
    quiet = loud ? 0 : quiet + 1;
    if (quiet >= endQuiet || kept.length >= most) return Buffer.concat(kept);
  }
}

/**
 * The loop. `mic` is an async iterator of chunks, `makeSink()` a new speaker for each reply (barge-in closes it), `talkFn`
 * is talk() unless a test hands another, `decode(file)` turns the reply's file into raw samples. Stops after `turns`
 * pieces or when the microphone ends. Answers one result per turn.
 */
export async function live({ request, mic, makeSink, talkFn = talk, decode = decodeSound, settings = SETTINGS, turns = Infinity, sleep, now, onTurn = () => {} }) {
  const watcher = makeOnsetWatcher(settings.barge_in);
  const bytes = Math.round(settings.barge_in.sample_rate * settings.barge_in.chunk_ms / 1000) * 2;
  const heardFolder = join(request.output, 'heard');
  mkdirSync(heardFolder, { recursive: true });
  const results = [];
  let first = [];
  let last = request.last ?? null;
  for (let turn = 0; turn < turns; turn += 1) {
    const piece = await collectUtterance(mic, watcher, settings, first);
    first = [];
    if (!piece) break;
    const audio = join(heardFolder, `piece-${turn}.wav`);
    writeFileSync(audio, wavOf(piece, settings.barge_in.sample_rate));
    const result = { turn, heard_piece_ms: Math.round(piece.length / 2 / settings.barge_in.sample_rate * 1000) };
    try {
      const said = await talkFn({ ...request, audio, last });
      last = said.next;
      const played = await playUntilSpoken({ reply: chunksOf(await decode(said.sound), bytes), mic, sink: makeSink(), settings: settings.barge_in, sleep, now });
      first = played.heard;
      Object.assign(result, { heard: said.heard, to: said.to, reply: said.reply, interrupted: played.interrupted, chunks_played: played.chunks_played, times: played.times, talk_times: said.times });
    } catch (error) {
      Object.assign(result, { error: error.message, heard: error.heard });
    }
    results.push(result);
    onTurn(result);
  }
  return results;
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--turns');
  const turns = at >= 0 ? Number(args.splice(at, 2)[1]) : Infinity;
  const request = JSON.parse(readFileSync(args[0] && args[0] !== '-' ? args[0] : 0, 'utf8'));
  const settings = SETTINGS;
  const bytes = Math.round(settings.barge_in.sample_rate * settings.barge_in.chunk_ms / 1000) * 2;
  const mic = chunksFromProgram(request.mic_argv ?? settings.barge_in.mic.argv, bytes);
  live({ request, mic, makeSink: () => sinkFromProgram(request.sink_argv ?? settings.barge_in.sink.argv), turns, onTurn: result => process.stdout.write(`${JSON.stringify(result)}\n`) })
    .catch(error => { process.stdout.write(`${JSON.stringify({ error: error.message })}\n`); process.exitCode = 1; })
    .finally(() => mic.return());
}
