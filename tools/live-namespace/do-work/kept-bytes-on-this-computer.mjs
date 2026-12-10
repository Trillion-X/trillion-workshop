/**
 * live-namespace/do-work/kept-bytes-on-this-computer.mjs
 *
 * Purpose
 *   Read a kept file's bytes by its identity, and keep bytes, through the person's own Files on this computer, for a program
 *   that runs here (code on this computer runs directly, Nov 26 2026): merge-changes-from-branches' `lines` and `derive` units,
 *   and continue-an-existing-cut's replay of plans. One owner, so every program reads and keeps bytes the same way.
 *
 * Invariants
 *   - A file is read whole as raw spans by read-a-whole-file.mjs, through the person's account command, and trusted only when
 *     its BLAKE3 is the identity asked. A file Files does not hold reads as null; every other failure is an error with the
 *     reader's own words.
 *   - Bytes are kept by send-files-from-this-computer.mjs and answered by their identity only once Files reads them back.
 *   - The account command is this computer's own setting (the run-sql settings' engine_operation_command, its first word),
 *     never a caller's input.
 *   - Reads and keeps run as separate programs started without waiting for each other, so a caller that asks for many
 *     identities at once (Promise.all) has them read at once. The same identity asked twice while it is being read is read once.
 *   - With a cache (local-identity-cache.mjs: the caller's declared folder and byte budget) an identity read or kept is kept
 *     there by its identity, and read from there next time without asking Files: the bytes are checked against the identity
 *     either way, so a damaged cache file is read again from Files.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { foldersOf } from './build-the-placed-program.mjs';
import { openIdentityCache } from './local-identity-cache.mjs';

/** The programs that read and keep Files bytes here: the whole-file reader, the direct sender, and the Files program it starts. */
export const FILES_PROGRAMS = {
  reader: fileURLToPath(new URL('./read-a-whole-file.mjs', import.meta.url)),
  sender: fileURLToPath(new URL('./send-files-from-this-computer.mjs', import.meta.url)),
  program: join(foldersOf().current, 'live-namespace'),
};

/** The person's account command on this computer: the first word of the run-sql settings' engine_operation_command. */
export function accountCommandHere(home = userInfo().homedir ?? homedir()) {
  const file = join(home, '.config', 'run-sql-in-my-database', 'settings.json');
  const words = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).engine_operation_command : null;
  if (!Array.isArray(words) || typeof words[0] !== 'string' || !words[0]) {
    throw new Error(`${file} names no engine_operation_command, so this computer has no account command to reach Files with.`);
  }
  return words[0];
}

/** Runs a program with its input on stdin, started at once and answered when it ends: {status, stdout, stderr}. */
function runProgram(program, args, input) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [program, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', error => resolve({ status: 1, stdout: '', stderr: error.message }));
    child.on('close', status => resolve({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** {readBytes(identity) -> Uint8Array | null, keepBytes(bytes) -> identity} through Files on this computer. */
export function keptBytesHere(command = null, files = FILES_PROGRAMS, cache = openIdentityCache(null)) {
  const commandOf = () => {
    const named = command ?? accountCommandHere();
    try { return { cli: realpathSync(named), invoked: basename(named) }; } catch { return { cli: named, invoked: basename(named) }; }
  };
  const reading = new Map();
  const readFromFiles = async identity => {
    const at = mkdtempSync(join(tmpdir(), 'kept-bytes-read-'));
    try {
      const out = join(at, 'file');
      const done = await runProgram(files.reader, [], JSON.stringify({ ...commandOf(), identity, out }));
      if (done.status !== 0) {
        const words = (done.stderr || done.stdout || '').trim();
        if (/not_found/.test(words)) return null;
        throw new Error(`Files could not read ${identity}: ${words.slice(-300) || `the reader exited ${done.status}`}`);
      }
      const bytes = new Uint8Array(readFileSync(out));
      if (makeHashCodeHexFromBytes(bytes) !== identity) throw new Error(`Files answered other bytes for ${identity}.`);
      cache.put(identity, bytes);
      return bytes;
    } finally {
      rmSync(at, { recursive: true, force: true });
    }
  };
  return {
    readBytes: async identity => {
      const held = cache.get(identity);
      if (held) {
        const bytes = new Uint8Array(held);
        if (makeHashCodeHexFromBytes(bytes) === identity) return bytes;
      }
      if (!reading.has(identity)) reading.set(identity, readFromFiles(identity).finally(() => reading.delete(identity)));
      return reading.get(identity);
    },
    keepBytes: async bytes => {
      const identity = makeHashCodeHexFromBytes(bytes);
      const at = mkdtempSync(join(tmpdir(), 'kept-bytes-keep-'));
      try {
        const path = join(at, `kept-${identity.slice(3, 11)}`), listing = join(at, 'list.jsonl');
        writeFileSync(path, bytes);
        writeFileSync(listing, `${JSON.stringify({ path, identity, bytes: bytes.length })}\n`);
        const done = await runProgram(files.sender, ['--program', files.program, '--state', join(at, 'state'), '--list', listing, '--priority', 'interactive']);
        const answers = (done.stdout || '').split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
        const kept = answers.find(answer => answer.identity === identity && !answer.refused && (answer.held || answer.read_back));
        if (!kept) throw new Error(`Files did not keep the bytes ${identity}: ${(done.stderr || done.stdout || '').trim().slice(-300) || `the sender exited ${done.status}`}`);
        cache.put(identity, bytes);
        return identity;
      } finally {
        rmSync(at, { recursive: true, force: true });
      }
    },
  };
}
