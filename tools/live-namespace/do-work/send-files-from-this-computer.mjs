#!/usr/bin/env node
/**
 * live-namespace/do-work/send-files-from-this-computer.mjs
 *
 * Purpose
 *   Start `live-namespace send-files` on the computer that holds both the files and the program, with each held value its
 *   settings name attached on its descriptor the way the engine attaches them: the vault reader's output for one held name
 *   is a pipe that becomes the program's descriptor N. Code on this computer runs directly; no engine call, no MCP piece.
 *
 * Invariants
 *   - A held value is never an argument, an environment variable, a file or a line of output: each reader writes it to a
 *     pipe that only the program reads (once, src/host/secrets.rs `Held::from_descriptors`).
 *   - The descriptors are the settings' own `attached` list; the held name of each is `<service>-<field>`.
 *   - The program's stdout (one answer line per file) and stderr (totals) pass through unchanged.
 *
 * Usage
 *   node send-files-from-this-computer.mjs --program <live-namespace> --state <folder>
 *        --list <file.jsonl> [--settings <file>] [--in-flight N] [--batch N] [--priority interactive|bulk]
 *   --list - keeps the program running and passes this process's stdin to it: one list line in, one answer line out.
 *   The vault reader is this computer's one setting, held_value_reader in the run-sql tool's settings file (vault-reader.mjs):
 *   `<reader> read NAME` writes NAME's value on stdout. No reader is ever an argument.
 */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { readOne, settingsFile, vaultReader } from './vault-reader.mjs';

function argsOf(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--') || argv[i + 1] === undefined) throw new Error('Unexpected word ' + argv[i]);
    flags[argv[i].slice(2)] = argv[i + 1];
  }
  return flags;
}

/** Each attached field's descriptor and held name, in descriptor order, from the run's settings. */
export function descriptorsOf(settings) {
  const attached = [...(settings.attached ?? [])].sort((a, b) => a.fd - b.fd);
  attached.forEach((field, at) => {
    if (field.fd !== 3 + at) throw new Error('attached descriptors must be 3, 4, 5, ... with none skipped');
  });
  return attached.map(field => ({ fd: field.fd, name: `${field.service}-${field.field}` }));
}

const flags = argsOf(process.argv.slice(2));
if (flags.reader !== undefined) throw new Error('--reader is not taken: this computer names its vault reader in ' + settingsFile() + ' (held_value_reader)');
for (const needed of ['program', 'state', 'list']) if (!flags[needed]) throw new Error('Give --' + needed);
const words = vaultReader();
if (!words) throw new Error('this computer keeps no run-sql settings file ' + settingsFile() + ', so it names no vault reader and nothing can be sent');
const sendSettingsFile = flags.settings ?? fileURLToPath(new URL('../on-a-computer/send-files-settings.json', import.meta.url));
const fields = descriptorsOf(JSON.parse(await readFile(sendSettingsFile, 'utf8')));
const readers = fields.map(({ name }) => readOne(words, name, spawn));
const args = ['send-files', '--state', flags.state, '--settings', sendSettingsFile, '--list', flags.list];
if (flags['in-flight']) args.push('--in-flight', flags['in-flight']);
if (flags.batch) args.push('--batch', flags.batch);
if (flags.priority) args.push('--priority', flags.priority);
const run = spawn(flags.program, args, { stdio: [flags.list === '-' ? 'inherit' : 'ignore', 'inherit', 'inherit', ...readers.map(reader => reader.stdout)] });
// The program holds its own ends now; this process keeps none of them open.
for (const reader of readers) reader.stdout.destroy();
run.on('exit', code => process.exit(code ?? 1));
