// tools/start-a-computer/test/fill-fields-systemd-words.test.mjs
//
// A unit's environment list is rendered so systemd reads back exactly the list the row names: each template's Environment=
// line is read back with a reader of systemd's own rules (config_parse_environ: extract_first_word with EXTRACT_UNQUOTE |
// EXTRACT_CUNESCAPE, then env_assignment_is_valid), since systemd-analyze is not on every computer the tests run on. When
// systemd-analyze is on this computer, the rendered unit is verified by it as well.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fill, systemdWord } from '../do-work/fill-fields.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const TEMPLATES = ['run-a-script.service', 'run-a-script-with-its-credentials.service', 'serve-a-built-program.service', 'serve-a-workshop-program.service'];
const ESCAPES = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', s: ' ', '\\': '\\', '"': '"', "'": "'" };

/** systemd's extract_first_word(EXTRACT_UNQUOTE | EXTRACT_CUNESCAPE) over a whole value: its words, unquoted. */
export function systemdWords(text) {
  const words = [];
  let index = 0;
  const escaped = () => {
    const next = text[index + 1];
    if (next === undefined) throw new Error('a backslash ends the line');
    if (next === 'x') { const hex = text.slice(index + 2, index + 4); index += 4; return String.fromCharCode(parseInt(hex, 16)); }
    if (!(next in ESCAPES)) throw new Error(`systemd refuses the escape \\${next}`);
    index += 2;
    return ESCAPES[next];
  };
  while (index < text.length) {
    while (index < text.length && /[ \t\n\r]/.test(text[index])) index += 1;
    if (index >= text.length) break;
    let word = '';
    let quote = null;
    while (index < text.length) {
      const character = text[index];
      if (quote) {
        if (character === quote) { quote = null; index += 1; } else if (character === '\\') word += escaped();
        else { word += character; index += 1; }
      } else if (character === '"' || character === "'") { quote = character; index += 1; }
      else if (character === '\\') word += escaped();
      else if (/[ \t\n\r]/.test(character)) break;
      else { word += character; index += 1; }
    }
    if (quote) throw new Error('an unclosed quote');
    words.push(word);
  }
  return words;
}

/** env_assignment_is_valid: a name of letters, digits and underscores, not starting with a digit, then `=`. */
const assignment = word => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);

const environment = [
  'WORKSHOP_COMMIT=46f1b071fdc14740bba499722caf82bce34b2774',
  'KEPT_PLACES=/var/lib/a/*.json /usr/local/lib/b/retained workshop trees.json',
  'SAYS=she said "go"',
  'WINDOWS_PATH=C:\\tools\\bin',
  'ALL=tab\there "and" back\\slash',
];

for (const name of TEMPLATES) {
  test(`${name}: systemd reads back exactly the row's environment`, () => {
    const template = readFileSync(join(here, '../read-data/unit-templates', name), 'utf8');
    const line = template.split('\n').find(text => text.startsWith('Environment={environment'));
    assert.ok(line, `${name} has an Environment= line for the row's list`);
    const rendered = fill(line, { environment }, name).slice('Environment='.length);
    const words = systemdWords(rendered);
    assert.deepEqual(words, environment);
    assert.ok(words.every(assignment), 'every word is an assignment systemd keeps');
  });
}

test('a value that needs no quoting renders the same bytes as before', () => {
  const plain = ['A=1', 'HOME=/var/lib/x', 'PATH=/usr/bin:/bin'];
  assert.equal(fill('Environment={environment|systemd}', { environment: plain }, 'u'), `Environment=${plain.join(' ')}`);
});

test('a word already written as one quoted word stays as written', () => {
  const quoted = '"KEPT_PLACES=/a/*.json /b/retained.json"';
  assert.equal(systemdWord(quoted, 'u'), quoted);
  assert.deepEqual(systemdWords(fill('{environment|systemd}', { environment: [quoted, 'B=2'] }, 'u')),
    ['KEPT_PLACES=/a/*.json /b/retained.json', 'B=2']);
});

test('a line break, and a form no one declared, are refused', () => {
  assert.throws(() => fill('{environment|systemd}', { environment: ['A=one\ntwo'] }, 'u'), /line break/);
  assert.throws(() => fill('{environment|shell}', { environment: ['A=1'] }, 'u'), /names the form shell/);
});

test('systemd-analyze verify accepts the rendered unit, where it is installed', t => {
  if (spawnSync('systemd-analyze', ['--version']).status !== 0) { t.skip('systemd-analyze is not on this computer; the reader above holds its rules'); return; }
  const folder = mkdtempSync(join(tmpdir(), 'fill-fields-'));
  const unit = join(folder, 'fill-fields-check.service');
  writeFileSync(unit, `[Service]\nType=oneshot\nExecStart=/bin/true\n${fill('Environment={environment|systemd}', { environment }, 'u')}\n`);
  const verified = spawnSync('systemd-analyze', ['verify', unit], { encoding: 'utf8' });
  assert.doesNotMatch(verified.stderr, /Invalid environment assignment/);
});

test('serve-a-workshop-program renders a pinned Workshop copy, npm ci in each named folder, and the program with its arguments', () => {
  const template = readFileSync(join(here, '../read-data/unit-templates/serve-a-workshop-program.service'), 'utf8');
  const rendered = fill(template, { description: 'Example player', credential_lines: 'LoadCredentialEncrypted=a:/etc/credstore.encrypted/a', state: '/var/lib/p',
    node_bin: '/opt/node/bin', workshop: '/opt/p-workshop', environment: ['A=1'], user: 'p', repository: 'https://example.test/w.git',
    workshop_commit: 'a'.repeat(40), npm_folders: 'tools/one tools/two', program: 'tools/x/do-work/x.mjs', arguments: '--port 1 --name a', writable: '/var/lib/p /opt/p-workshop' }, 'u');
  assert.doesNotMatch(rendered, /\{[a-z_|]+\}/, 'every field is filled');
  assert.match(rendered, /^ExecStart=\/bin\/sh -c 'cd \/opt\/p-workshop && exec node \/opt\/p-workshop\/tools\/x\/do-work\/x\.mjs --port 1 --name a'$/m);
  assert.match(rendered, /for folder in tools\/one tools\/two; do/);
  assert.match(rendered, /checkout -q --detach a{40}/);
});
