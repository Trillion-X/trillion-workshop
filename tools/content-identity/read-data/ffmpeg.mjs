#!/usr/bin/env node
// tools/content-identity/read-data/ffmpeg.mjs
//
// The one way a Workshop tool runs ffmpeg. A tool runs this program wherever it would run `ffmpeg`: the same arguments, the
// same standard input, output and error, the same exit code. When ffmpeg succeeds, every file it wrote gets its made-from
// record (made-from.mjs) at that moment, so no actor ever declares what made a file (Brian, Dec 9 2026, 8:44 PM CST: "the
// aiagen tor a human or a racon shoudlnt avhe tomaualy declare whtat htey did that is the abusrd part"):
//   tool     the program that ran ffmpeg (the Workshop file in its parent's command line, tools/<tool>/...)
//   recipe   the identity of the exact arguments and the bytes of every input they bind (ffmpegBinding)
//   inputs   each input file by identity and path; run and made_by from WF_RUN and WF_ACTOR
// A run whose outputs are a pipe, standard output or the null muxer writes no file and records nothing.
//
//   import { FFMPEG } from '.../content-identity/read-data/ffmpeg.mjs';   spawn(FFMPEG, args), execFileSync(FFMPEG, args)
//   (FFMPEG is the `ffmpeg` script beside this file; it starts this runner with MADE_FROM_NODE, the caller's own node)
//   Python: from made_from import FFMPEG                                    subprocess.run([FFMPEG, ...])
//
// The ffmpeg program run is FFMPEG_PROGRAM when set (a tool that resolved its own build of ffmpeg sets it), else `ffmpeg`.
// A caller that already bound the same arguments in its own process (media-composition's stage runner, with its digest
// cache) hands that binding in MADE_FROM_BINDING ({identity, inputs: [{path, bytes}]}); it is used only when its identity is
// the identity of these exact arguments over the inputs it names.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeHashCodeHasher, makeHashCodeHexFromBytes } from './identity.mjs';
import { forgetMadeFrom, recordMadeFrom } from './made-from.mjs';

/** The program a tool runs in place of `ffmpeg`: the `ffmpeg` script beside this file, which starts this runner. */
export const FFMPEG = fileURLToPath(new URL('./ffmpeg', import.meta.url));
const RUNNER = fileURLToPath(import.meta.url);
// The node this program runs on starts the runner, so a child given a run path without node still has it.
process.env.MADE_FROM_NODE ??= process.execPath;

// ffmpeg options that take no value; every other option takes the next argument as its value.
const FLAGS = new Set(['-y', '-n', '-nostdin', '-stdin', '-hide_banner', '-nostats', '-stats', '-shortest', '-re', '-an', '-vn', '-sn',
  '-dn', '-copyts', '-start_at_zero', '-accurate_seek', '-noaccurate_seek', '-xerror', '-ignore_unknown', '-benchmark',
  '-benchmark_all', '-autorotate', '-noautorotate', '-report', '-dump', '-hex', '-debug_ts', '-copytb', '-apad', '-reinit_filter',
  '-fix_sub_duration', '-noautoscale', '-autoscale', '-bitexact', '-version', '-h', '-help', '-L', '-formats', '-filters', '-codecs',
  '-encoders', '-decoders', '-pix_fmts', '-sample_fmts', '-layouts', '-buildconf', '-protocols', '-muxers', '-demuxers', '-devices',
  '-hwaccels', '-bsfs', '-colors']);
const PATTERN = /%0?\d*d/;

/** The files of a numbered pattern (frame-%04d.png) that exist now, in order; a plain path that exists is itself. */
function filesOf(arg) {
  if (existsSync(arg) && statSync(arg).isFile()) return [arg];
  if (!PATTERN.test(basename(arg)) || !existsSync(dirname(arg))) return [];
  const escaped = basename(arg).split(/(%0?\d*d)/).map(part => /^%0?\d*d$/.test(part)
    ? '\\d+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('');
  const pattern = new RegExp(`^${escaped}$`);
  return readdirSync(dirname(arg)).filter(file => pattern.test(file)).sort().map(file => join(dirname(arg), file));
}

/** The concat list's file references, read as ffmpeg's concat demuxer reads them. */
function concatReferences(list) {
  const found = [];
  for (const line of readFileSync(list, 'utf8').split(/\r?\n/)) {
    if (!/^\s*file\s/.test(line)) continue;
    const text = line.replace(/^\s*file\s+/, '');
    let quoted = false, reference = '', at = 0;
    for (; at < text.length; at++) {
      const character = text[at];
      if (character === "'") quoted = !quoted;
      else if (character === '\\' && !quoted && at + 1 < text.length) reference += text[++at];
      else if (!quoted && /\s/.test(character)) break;
      else reference += character;
    }
    if (quoted || !reference || text.slice(at).trim() && !text.slice(at).trim().startsWith('#'))
      throw new Error('A concat stage input reference cannot be bound.');
    found.push(resolve(dirname(list), reference));
  }
  return found;
}

/**
 * {identity, inputs: [{path, bytes}]}: the identity of the exact arguments and the bytes of every input file they bind (an
 * `-i` file, each file of a numbered pattern, and each file a concat list names), read by `identityOf(path)`.
 */
export function ffmpegBinding(args, identityOf) {
  const inputs = [];
  const binding = new Set();
  const keep = path => {
    if (binding.has(path)) throw new Error('A stage input reference cycle cannot be bound.');
    if (statSync(path).isFile()) inputs.push({ path, bytes: identityOf(path) });
  };
  let inputFormat = null;
  args.forEach((arg, index) => {
    if (args[index - 1] === '-f') inputFormat = arg;
    if (args[index - 1] !== '-i' || typeof arg !== 'string') return;
    const format = inputFormat; inputFormat = null;
    const files = filesOf(arg);
    for (const path of files) keep(path);
    if (format === 'concat' && files.length === 1) {
      binding.add(arg);
      for (const reference of concatReferences(arg)) keep(reference);
      binding.delete(arg);
    }
  });
  return { identity: makeHashCodeHexFromBytes(Buffer.from(JSON.stringify({ args, inputs }))), inputs };
}

/** The file outputs of an ffmpeg argument list, as given (a numbered pattern stays a pattern); pipes and null are none. */
export function ffmpegOutputs(args) {
  const outputs = [];
  let format = null;
  for (let at = 0; at < args.length; at++) {
    const arg = String(args[at]);
    if (arg === '-i') { at += 1; format = null; continue; }
    if (arg.startsWith('-') && arg !== '-') {
      if (FLAGS.has(arg)) continue;
      if (arg === '-f') format = String(args[at + 1]);
      at += 1;
      continue;
    }
    if (arg !== '-' && !arg.startsWith('pipe:') && arg !== '/dev/null' && format !== 'null' && !/^[a-z][a-z0-9+.-]*:\/\//i.test(arg)) outputs.push(arg);
    format = null;
  }
  return outputs;
}

// Identities of files already read on this computer, by exact file version (device, inode, size and nanosecond times), so a
// recording cut into many windows is read once, not once per window. A changed file has another version and is read again.
const CACHE = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'trillion-made-from', 'identities.json');
const CACHE_ENTRIES = 4096;
const versionOf = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');

function identityReader() {
  let known = {};
  try { known = JSON.parse(readFileSync(CACHE, 'utf8')); } catch { /* a cache that cannot be read is empty */ }
  let added = false;
  const read = path => {
    const before = statSync(path, { bigint: true }), key = versionOf(before);
    if (known[key]) return known[key];
    const hasher = makeHashCodeHasher(), chunk = Buffer.allocUnsafe(8 * 1024 * 1024), fd = openSync(path, 'r');
    try {
      for (let got; (got = readSync(fd, chunk, 0, chunk.length, null)) > 0;) hasher.update(chunk.subarray(0, got));
    } finally { closeSync(fd); }
    const identity = hasher.identity();
    if (versionOf(statSync(path, { bigint: true })) !== key) throw new Error(`An input changed while its identity was read: ${path}`);
    known[key] = identity; added = true;
    return identity;
  };
  read.save = () => {
    if (!added) return;
    try {
      const keys = Object.keys(known);
      const kept = Object.fromEntries(keys.slice(Math.max(0, keys.length - CACHE_ENTRIES)).map(key => [key, known[key]]));
      mkdirSync(dirname(CACHE), { recursive: true });
      const next = `${CACHE}.${process.pid}`;
      writeFileSync(next, JSON.stringify(kept));
      renameSync(next, CACHE);
    } catch { /* a cache that cannot be written only costs a later read */ }
  };
  return read;
}

/** The Workshop program that ran this one: the first file under a tools/<tool>/ (or a packed /opt/<tool>/) folder in its parents' command lines. */
export function runningTool(pid = process.ppid) {
  for (let depth = 0, at = pid; depth < 4 && at > 1; depth++) {
    const line = spawnSync('ps', ['-o', 'ppid=,command=', '-p', String(at)], { encoding: 'utf8' }).stdout?.trim() ?? '';
    const [, parent, command] = line.match(/^(\d+)\s+(.*)$/) ?? [];
    if (!command) break;
    // the runner's own path (a parent that only starts it, such as `time`) names no tool
    const named = command.replaceAll(RUNNER, ' ').replaceAll(FFMPEG, ' ');
    const found = named.match(/(?:^|[\s/])tools\/([a-z0-9][a-z0-9-]*\/[^\s'"]+)/) ?? named.match(/\/opt\/([a-z0-9][a-z0-9-]*\/(?:do-work|read-data)\/[^\s'"]+)/);
    if (found) return `tools/${found[1]}`;
    at = Number(parent);
  }
  return 'ffmpeg';
}

/** Record each file the run wrote; a stale record of an output is taken away before ffmpeg runs, so a failed run leaves none. */
export function recordOutputs(args, { tool = null, handed = process.env.MADE_FROM_BINDING } = {}) {
  const outputs = ffmpegOutputs(args).flatMap(filesOf);
  if (!outputs.length) return [];
  tool ??= runningTool();
  const read = identityReader();
  let binding = null;
  if (handed) {
    const given = JSON.parse(handed);
    if (given?.identity === makeHashCodeHexFromBytes(Buffer.from(JSON.stringify({ args, inputs: given.inputs })))) binding = given;
  }
  binding ??= ffmpegBinding(args, read);
  read.save();
  return outputs.map(out => recordMadeFrom(out, { tool, recipe: binding.identity,
    inputs: binding.inputs.map(({ path, bytes }) => ({ identity: bytes, path })) }));
}

/** Run ffmpeg with `args` as a tool would, recording what it wrote; resolves to its exit code. */
export function runFfmpeg(args, { program = process.env.FFMPEG_PROGRAM || 'ffmpeg' } = {}) {
  if (program && existsSync(program) && [FFMPEG, RUNNER].includes(realpathSync(program))) throw new Error('FFMPEG_PROGRAM names this runner, not ffmpeg.');
  for (const out of ffmpegOutputs(args)) for (const file of filesOf(out)) forgetMadeFrom(file);
  return new Promise((done, failed) => {
    const child = spawn(program, args, { stdio: 'inherit' });
    const pass = signal => () => child.kill(signal);
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, pass(signal));
    child.on('error', failed);
    child.on('close', (code, signal) => {
      if (code === 0) {
        try { recordOutputs(args); } catch (error) { process.stderr.write(`made-from: ${error.message}\n`); return done(1); }
      }
      done(signal ? 128 + ({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1, SIGKILL: 9 }[signal] ?? 1) : code ?? 1);
    });
  });
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  runFfmpeg(process.argv.slice(2)).then(code => { process.exitCode = code; },
    error => { process.stderr.write(`ffmpeg could not be run: ${error.message}\n`); process.exitCode = 127; });
}
