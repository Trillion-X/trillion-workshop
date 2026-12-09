// tools/start-a-computer/test/site-release-follows-its-rules.test.mjs
//
// A unit that declares the site it serves (`serves_site`) is applied only when the release it serves names the source commit it
// was made from (site.json source: { repository, commit }) and that source passes the site's own rules: the one-look checker
// under the folders the site's row names, and the page-words gate over the row's words files with the site's grade_rule rows.
// Every refusal comes before the first remote step. The repositories are real git repositories on this computer, reached by a
// git address through git's own url.<base>.insteadOf, so the fetch, the site.json read and the archive are the apply's own.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { applyAComputerRow } from '../do-work/start-a-computer.mjs';
import { runHere, scratchRoot } from '../do-work/check-a-sites-release.mjs';

const ADDRESS = 'ssh://git.example.test/site.git';
const SITE = 'site.example.com', STORE = 'example_store', RULES = 'example_rules';

// A repository standing for the site's host: every commit made here is fetched back by ADDRESS.
const origin = tempFolder(join(tmpdir(), 'site-release-origin-'));
const git = (...args) => execFileSync('git', ['-C', origin, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'example@example.test', GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'example@example.test' } }).trim();
git('init', '-q');
git('config', 'uploadpack.allowAnySHA1InWant', 'true');
const here = (argv, options = {}) => runHere(argv, { ...options, env: { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${origin}.insteadOf`, GIT_CONFIG_VALUE_0: ADDRESS } });

/** One commit of exactly these files (path -> text), on no branch: its full id. */
function commitOf(files) {
  git('rm', '-rq', '--cached', '--ignore-unmatch', '.');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(origin, path)), { recursive: true });
    writeFileSync(join(origin, path), text);
    git('add', '-f', path);
  }
  return git('commit-tree', git('write-tree'), '-m', 'example');
}

/** A release tree whose site.json names `source` (none when undefined). */
const releaseOf = source => commitOf({ 'site.json': `${JSON.stringify({ vars: {}, ...(source === undefined ? {} : { source }) })}\n`, 'serve.mjs': '// serves the site\n' });

const CLEAN_PAGE = "export const home = { heading: 'Plans that fit how you work' };\n";
const CLEAN_WORDS = { comment: 'Notes for the writer — never shown.', heading: 'Plans that fit how you work', lead: 'Pick the plan that fits the work you do each week.' };
const sourceOf = (page, words) => commitOf({ 'pages/home.mjs': page, 'words/copy.json': `${JSON.stringify(words, null, 1)}\n`, 'notes/elsewhere.mjs': "const eyebrow = 'outside every root';\n" });

// Two measured rules of the shape the page-words gate reads, each with known cases that fail and pass.
const RULE_ROWS = [
  { id: 'grade_rule:example-dash', facts: { id: 'example-dash', decided_by: 'measured', reads: { kind: 'text-lines', include_headings: true }, says: '"{text}" uses a long dash.', fails_when: [{ op: 'matches', than: '—|\\s–\\s|\\s--\\s', value: 'text' }],
    calibration: [{ expect: true, values: { text: 'It lands — always.' } }, { expect: false, values: { text: 'It lands where you aim.' } }] } },
  { id: 'grade_rule:example-label-line', facts: { id: 'example-label-line', decided_by: 'measured', reads: { kind: 'text-lines', include_headings: true }, says: '"{text}" opens with a label and a colon.', fails_when: [{ op: 'matches', than: '(^|[.!?]\\s+)\\s*([^\\s:.!?]+\\s+){0,5}[^\\s:.!?]+:\\s+(?![\\d\\p{Lu}][^.!?]*$)[^\\s"“\']', flags: 'u', value: 'text' }],
    calibration: [{ expect: true, values: { text: 'Included: two lessons a week.' } }, { expect: false, values: { text: 'Two lessons a week are included.' } }] } },
];

/** The SQL answers a site's account gives: its site_page_sets row and its rules' database. */
function askOf(row = {}) {
  const asked = [];
  const ask = async request => {
    asked.push(request);
    if (request.sql.includes('source_repository')) return { rows: [{ source_repository: ADDRESS, one_look_roots: ['pages'], page_words_files: [{ path: 'words/copy.json', notes: ['comment'] }], ...row }] };
    if (request.sql.includes('grade_rules_databases')) return { rows: [{ site_database: 'example_site_words', grade_rules_databases: [RULES] }] };
    if (request.database === RULES) return { rows: RULE_ROWS };
    throw new Error(`unexpected SQL ${request.sql}`);
  };
  return { ask, asked };
}

const unit = release => ({
  unit: 'example-site.service', template: 'tools/keep-an-engine-on-a-computer/serve-computer.service', description: 'Example site', user: 'example-site',
  state: '/var/lib/example-site', builds: '/var/lib/example-site/builds', program: 'serve.mjs', settings_file: '/etc/example-site/computer.json',
  settings: { listen: '127.0.0.1:7199' }, writable: '/var/lib/example-site',
  source: { repository: ADDRESS, commit: release, build: ['true'], output: '.' },
  serves_site: { site: SITE, store: STORE },
});
const request = release => ({
  machine: { address: '192.0.2.41', name: 'example-site' }, ssh: { known_hosts: '/dev/null' },
  computer_row: { address: '192.0.2.41', name: 'example-site', runs: { health_listen: '127.0.0.1:7199', units: [unit(release)], unmanaged: [] } },
});

// A run that stands for the first remote step: reaching it means every check before the apply passed.
const reached = new Error('reached the computer');
function recordingRun() {
  const calls = [];
  return { calls, run: async (...args) => { calls.push(args); throw reached; } };
}

test('a release whose source passes the site\'s rules applies: the first remote step is reached, and a note the row names is not judged', async () => {
  const { calls, run } = recordingRun();
  const { ask, asked } = askOf();
  await assert.rejects(applyAComputerRow(request(releaseOf({ repository: ADDRESS, commit: sourceOf(CLEAN_PAGE, CLEAN_WORDS) })), { run, ask, here }), error => error === reached);
  assert.ok(calls.length >= 1, 'a remote step was asked: the reads of the computer go out together, so more than one may be asked before the first answers');
  assert.deepEqual(asked.map(one => one.database), [STORE, STORE, RULES]);
});

test('an eyebrow slot and words that break the site\'s rules refuse the apply before any write, naming each finding', async () => {
  const { calls, run } = recordingRun();
  const source = sourceOf("export const home = { eyebrow: 'New', heading: 'Plans that fit how you work' };\n",
    { ...CLEAN_WORDS, lead: 'Included: two lessons a week.', close: 'Book a time — we answer the same day.' });
  await assert.rejects(applyAComputerRow(request(releaseOf({ repository: ADDRESS, commit: source })), { run, ask: askOf().ask, here }), error => {
    assert.equal(error.exit, 2);
    assert.match(error.message, new RegExp(`^example-site\\.service serves ${SITE.replaceAll('.', '\\.')}: its source ${ADDRESS} ${source} breaks the site's rules\\. Apply refused before any write\\.`));
    assert.match(error.message, /\npages\/home\.mjs:1: no-eyebrow: export const home = \{ eyebrow: 'New'/);
    assert.match(error.message, /\nno-eyebrow: No eyebrow/);
    assert.match(error.message, /\nwords\/copy\.json: "Included: two lessons a week\." opens with a label and a colon\./);
    assert.match(error.message, /\nwords\/copy\.json: "Book a time — we answer the same day\." uses a long dash\./);
    assert.doesNotMatch(error.message, /notes\/elsewhere\.mjs|Notes for the writer/);
    return true;
  });
  assert.equal(calls.length, 0);
});

test('a release whose site.json names no source refuses the apply before any write', async () => {
  const { calls, run } = recordingRun();
  const release = releaseOf(undefined);
  await assert.rejects(applyAComputerRow(request(release), { run, ask: askOf().ask, here }),
    new RegExp(`serves ${SITE.replaceAll('.', '\\.')}: the release ${release} names no source in its site\\.json: source: \\{ repository, commit \\}.*Apply refused before any write\\.`));
  assert.equal(calls.length, 0);
});

test('a release made from another repository than the site\'s row names refuses the apply before any write', async () => {
  const { calls, run } = recordingRun();
  const release = releaseOf({ repository: 'ssh://git.example.test/other.git', commit: sourceOf(CLEAN_PAGE, CLEAN_WORDS) });
  await assert.rejects(applyAComputerRow(request(release), { run, ask: askOf().ask, here }), /was made from ssh:\/\/git\.example\.test\/other\.git, not site\.example\.com's source_repository ssh:\/\/git\.example\.test\/site\.git\. Apply refused before any write\./);
  assert.equal(calls.length, 0);
});

test('a site row with facts missing, a root the source lacks, or no SQL reader refuses the apply before any write', async () => {
  const release = releaseOf({ repository: ADDRESS, commit: sourceOf(CLEAN_PAGE, CLEAN_WORDS) });
  const cases = [
    [{ ask: askOf({ one_look_roots: null }).ask }, /row names no one_look_roots/],
    [{ ask: askOf({ page_words_files: null }).ask }, /row names no page_words_files/],
    [{ ask: askOf({ source_repository: null }).ask }, /row names no source_repository/],
    [{ ask: askOf({ one_look_roots: ['pages', 'screens'] }).ask }, /screens.*Apply refused before any write\./s],
    [{ ask: async () => ({ rows: [] }) }, /has no site_page_sets row in example_store/],
    [{}, /this computer names no SQL reader \(the local_reader of tools\/run-sql-in-my-database's computer settings\)/],
  ];
  for (const [given, refusal] of cases) {
    const { calls, run } = recordingRun();
    await assert.rejects(applyAComputerRow(request(release), { run, here, ...given }), refusal);
    assert.equal(calls.length, 0);
  }
});

test('a release that cannot be fetched, and a serves_site of the wrong shape, refuse the apply before any write', async () => {
  const { calls, run } = recordingRun();
  await assert.rejects(applyAComputerRow(request('f'.repeat(40)), { run, ask: askOf().ask, here }), /serves site\.example\.com: .*Apply refused before any write\./s);
  const wrong = request('f'.repeat(40));
  wrong.computer_row.runs.units[0].serves_site = SITE;
  await assert.rejects(applyAComputerRow(wrong, { run, ask: askOf().ask, here }), /serves_site is \{ site, store \}/);
  assert.equal(calls.length, 0);
});

test('the release and its source are fetched inside the declared scratch root, and the check leaves nothing there', async () => {
  const { run } = recordingRun();
  const folders = [];
  const watched = (argv, options) => { if (argv[0] === 'git' && argv[1] === 'init') folders.push(argv.at(-1)); return here(argv, options); };
  const root = scratchRoot();
  const before = existsSync(root) ? readdirSync(root) : [];
  await assert.rejects(applyAComputerRow(request(releaseOf({ repository: ADDRESS, commit: sourceOf(CLEAN_PAGE, CLEAN_WORDS) })), { run, ask: askOf().ask, here: watched }), error => error === reached);
  assert.equal(folders.length, 1);
  assert.ok(folders[0].startsWith(realpathSync(root) + '/'), folders[0]);
  assert.deepEqual(readdirSync(root), before);
});
