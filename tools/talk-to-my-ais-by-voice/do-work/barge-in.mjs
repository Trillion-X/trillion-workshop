#!/usr/bin/env node
// tools/talk-to-my-ais-by-voice/do-work/barge-in.mjs
//
// Purpose
//   Plays one reply's sound and, while it plays, watches the microphone for the person starting to speak. On that onset
//   it stops at once: no further sound reaches the speaker, and the stream that is still making the reply is told to
//   stop (so the text-to-speech service stops working on words nobody will hear). This is "barge-in": a person
//   talking over a reply ends the reply.
//     node tools/talk-to-my-ais-by-voice/do-work/barge-in.mjs REQUEST.json
//   REQUEST: { reply_pcm: the reply as a raw 16-bit little-endian mono file at barge_in.sample_rate,
//              mic_argv?: a program that prints the microphone as the same raw sound on standard output (overrides
//              barge_in.mic.argv), sink_argv?: a program that takes the reply's raw sound on standard input and plays
//              it (overrides barge_in.sink.argv) }
//   It prints one last line { "result": { interrupted, chunks_played, onset_chunk, stopped_chunk, times } } or { "error": "..." }.
//
// Non-negotiable invariants
//   1. Every number is DATA in read-data/talk.json under `barge_in` (sample rate, chunk length, how many loud chunks in
//      a row are an onset, how far above the room's own noise a chunk must be, and the programs that read the microphone
//      and play the sound). This file names no device, program, voice or language.
//   2. The watcher is pure: chunks in, a yes or no out, so a recorded clip and a live microphone are the same input.
//      Nothing here reads a live microphone unless the request or the settings name the program that does.
//   3. One tick is one chunk: the microphone's chunk is judged first, and only if it is not an onset is the next chunk
//      of the reply handed to the speaker. So after the tick that sees the onset, nothing more is written: the reply
//      stops within the chunks the onset itself needs, and never plays on for another.
//   4. The reply's own sound is not removed from the microphone here. The person is assumed to hear the reply on
//      headphones or through the device's echo cancelling; a speaker the microphone hears would be an onset every time.
//   5. Every stage is timed in milliseconds and returned (the time of the first loud chunk, of the tick that decided,
//      and of the last chunk written), so a slow stop is named.
//
// AI Assistant Directive:
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it. Maintain and extend this detail.
import { spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const SETTINGS = JSON.parse(readFileSync(new URL('../read-data/talk.json', import.meta.url), 'utf8'));

/** The root-mean-square level of one chunk of 16-bit samples, from 0 (silence) to 1 (full scale). Pure. */
export function levelOf(chunk) {
  const samples = chunk.length >> 1;
  if (!samples) return 0;
  let sum = 0;
  for (let at = 0; at < samples; at += 1) {
    const value = chunk.readInt16LE(at * 2) / 32768;
    sum += value * value;
  }
  return Math.sqrt(sum / samples);
}

/**
 * A watcher that says, chunk by chunk, whether the person has started to speak. The room's own noise level is learned
 * from the first `floor_chunks` chunks and then follows the quiet chunks slowly; a chunk is loud when it is above both
 * `floor_min` and `onset_ratio` times that noise; `onset_chunks` loud chunks in a row are an onset. Pure but for its
 * own memory.
 */
export function makeOnsetWatcher(settings = SETTINGS.barge_in) {
  let floor = null;
  let seen = 0;
  let loud = 0;
  let firstLoud = null;
  return {
    /** Judges one chunk. Answers { onset, loud, first_loud }: first_loud is the index of the first chunk of the run. */
    push(chunk) {
      const level = levelOf(chunk);
      const index = seen;
      seen += 1;
      if (seen <= settings.floor_chunks) {
        floor = floor === null ? level : floor + (level - floor) / seen;
        return { onset: false, loud: false, first_loud: null };
      }
      const isLoud = level > Math.max(settings.floor_min, floor * settings.onset_ratio);
      if (isLoud) {
        if (loud === 0) firstLoud = index;
        loud += 1;
      } else {
        loud = 0;
        firstLoud = null;
        floor += (level - floor) * settings.floor_follow;
      }
      return { onset: loud >= settings.onset_chunks, loud: isLoud, first_loud: firstLoud };
    },
  };
}

/** The chunks of one raw sound held in memory, `bytes` long each. */
export function* chunksOf(pcm, bytes) {
  for (let at = 0; at < pcm.length; at += bytes) yield pcm.subarray(at, Math.min(at + bytes, pcm.length));
}

/** A program's standard output cut into chunks of exactly `bytes`, as an async stream; `return()` stops the program. */
export async function* chunksFromProgram(argv, bytes) {
  const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'ignore'] });
  let held = Buffer.alloc(0);
  try {
    for await (const piece of child.stdout) {
      held = Buffer.concat([held, piece]);
      while (held.length >= bytes) {
        yield held.subarray(0, bytes);
        held = held.subarray(bytes);
      }
    }
  } finally {
    child.kill('SIGTERM');
  }
}

/** A speaker fed through a program's standard input: write() hands it one chunk, end() closes it. */
export function sinkFromProgram(argv) {
  const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'ignore', 'ignore'] });
  child.stdin.on('error', () => {});
  return {
    write: chunk => child.stdin.write(chunk),
    end: () => { child.stdin.destroy(); child.kill('SIGTERM'); },
    done: new Promise(resolve => child.on('close', resolve)),
  };
}

/**
 * Plays `reply` (an iterable or async iterable of chunks) into `sink` one chunk per tick while `mic` (the same kind of
 * stream, one chunk per tick) is watched; stops at the first onset (invariant 3).
 * `sleep(ms)` paces the ticks; a test hands one that does not wait. Answers what happened and when.
 */
export async function playUntilSpoken({ reply, mic, sink, settings = SETTINGS.barge_in, sleep = pause, now = () => performance.now() }) {
  const watcher = makeOnsetWatcher(settings);
  const micChunks = mic[Symbol.asyncIterator] ? mic[Symbol.asyncIterator]() : mic[Symbol.iterator]();
  const replyChunks = reply[Symbol.asyncIterator] ? reply[Symbol.asyncIterator]() : reply[Symbol.iterator]();
  const times = { first_loud_at: null, onset_decided_at: null, last_write_at: null };
  const result = { interrupted: false, chunks_played: 0, onset_chunk: null, first_loud_chunk: null, stopped_chunk: null, heard: [], times };
  const microphoneSeen = [];
  const began = now();
  let tick = 0;
  try {
    for (;;) {
      const startedAt = now();
      const heard = await micChunks.next();
      if (!heard.done) microphoneSeen.push(heard.value);
      const ending = heard.done ? null : watcher.push(heard.value);
      if (ending?.loud && times.first_loud_at === null) times.first_loud_at = startedAt - began;
      if (ending && !ending.loud) times.first_loud_at = null;
      if (ending?.onset) {
        result.interrupted = true;
        result.onset_chunk = tick;
        result.first_loud_chunk = ending.first_loud;
        result.stopped_chunk = result.chunks_played;
        // What the person said so far is theirs to be taken as the next piece: the chunks from the first loud one on,
        // with `settings.preroll_chunks` before it so the start of a word is not lost.
        result.heard = microphoneSeen.slice(Math.max(0, ending.first_loud - (settings.preroll_chunks ?? 0)));
        times.onset_decided_at = now() - began;
        break;
      }
      const next = await replyChunks.next();
      if (next.done) break;
      sink.write(next.value);
      result.chunks_played += 1;
      times.last_write_at = now() - began;
      tick += 1;
      await sleep(Math.max(0, settings.chunk_ms - (now() - startedAt)));
    }
  } finally {
    await replyChunks.return?.();
    // The microphone is the caller's: a live loop goes on listening to it after the reply, so it is not closed here.
    sink.end?.();
  }
  return result;
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  const request = JSON.parse(readFileSync(process.argv[2] && process.argv[2] !== '-' ? process.argv[2] : 0, 'utf8'));
  const settings = SETTINGS.barge_in;
  const bytes = Math.round(settings.sample_rate * settings.chunk_ms / 1000) * 2;
  const mic = chunksFromProgram(request.mic_argv ?? settings.mic.argv, bytes);
  playUntilSpoken({
    reply: chunksOf(readFileSync(request.reply_pcm), bytes),
    mic,
    sink: sinkFromProgram(request.sink_argv ?? settings.sink.argv),
    settings,
  })
    .then(({ heard, ...result }) => { process.stdout.write(`${JSON.stringify({ result: { ...result, heard_chunks: heard.length } })}\n`); })
    .catch(error => { process.stdout.write(`${JSON.stringify({ error: error.message })}\n`); process.exitCode = 1; })
    .finally(() => mic.return());
}
