import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { judgeCall, writtenPaths } from '../do-work/check-where-work-is-kept.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'do-work', 'check-where-work-is-kept.mjs');

// Rules of the shape the check row record:check:work-is-kept-in-trillion-not-on-disk carries; the repository and
// list names are made up for the test.
const RULES = {
  source_repositories: ['example-owner/example-tools'],
  scratch: '.git/scratch',
  new_files_refused: [{ why: 'Markdown note', pattern: '\\.md$', except: '(^|/)(README|CONTRIBUTING|CHANGELOG)\\.md$', list: 'list:notes' }],
  list_copies: [{ folder: '~/kept-lists/notes', list: 'list:notes' }],
  list_copy_sync: 'read-list-view\\.mjs[^\\n]*--refresh',
  refused_places: [
    { place: '/tmp', why: 'a temporary file, outside every repository', list: 'list:notes' },
    { place: tmpdir(), why: 'a temporary file, outside every repository', list: 'list:notes' },
    { place: '/private/var/folders', why: 'a temporary file, outside every repository', list: 'list:notes' },
    { place: '/var/folders', why: 'a temporary file, outside every repository', list: 'list:notes' },
    { place: '~', why: 'a file in the home folder, outside every repository', list: 'list:notes' },
    { place: '~/.orchestra', why: 'the old orchestra folder', list: 'list:notes' },
    { place: '~/.orchestra/data', why: 'the old orchestra data folder', list: 'list:data' },
    { place: '~/.claude/**/memory', why: 'a Claude memory file', list: 'list:memories' },
  ],
  lists: {
    'list:notes': { type: 'record:note', value: { name: '{name}', text: '<what you were writing>' } },
    'list:memories': { type: 'record:memory', value: { says: '<what to remember>' } },
    'list:data': { type: 'record:data', value: { from: '{file}', value: '<the data>' } },
  },
  default_list: 'list:notes',
};

function world(t) {
  const base = tempFolder(join(tmpdir(), 'check-where-work-is-kept-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const root = join(home, 'code', 'example-tools');
  mkdirSync(root, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'git@example.test:example-owner/example-tools.git');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'reader.mjs'), 'x\n');
  writeFileSync(join(root, '.gitignore'), 'build/\n');
  git('add', '.');
  return { home, root };
}

const write = (file_path) => ({ tool_name: 'Write', tool_input: { file_path } });
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });

test('the fixtures that pass: tracked source, a new source file, the scratch, a README, the list-copy sync, /dev/null', async (t) => {
  const { home, root } = world(t);
  for (const call of [
    write(join(root, 'src', 'reader.mjs')),
    { tool_name: 'Edit', tool_input: { file_path: join(root, 'src', 'reader.mjs') } },
    write(join(root, 'src', 'writer.mjs')),
    write(join(root, 'tools', 'new-tool', 'README.md')),
    write(join(root, '.git', 'scratch', 'plan.json')),
    bash('mkdir -p .git/scratch/run && git archive HEAD | tar -x -C .git/scratch/run'),
    bash('node tools/read-a-list-view/do-work/read-list-view.mjs --config c.json --refresh list:notes'),
    bash('npm test 2>/dev/null | tail -5 > /dev/stderr'),
    bash('git status && git log --oneline -3'),
  ]) {
    const result = await judgeCall({ call, root, rules: RULES, home });
    assert.equal(result.valid, true, JSON.stringify(call));
    assert.deepEqual(result.warnings, [], JSON.stringify(call));
  }
});

test('the fixtures that refuse: /tmp, home, an orchestra folder, its data, Claude memory, a new .md note, a list copy', async (t) => {
  const { home, root } = world(t);
  const cases = [
    [write('/tmp/plan.md'), 'list:notes', 'temporary'],
    [bash('echo plan > ~/plan.txt'), 'list:notes', 'home folder'],
    [bash('cat > ~/.orchestra/state.json <<EOF\n{"a": 1}\nEOF'), 'list:notes', 'orchestra folder'],
    [bash('cp out.json ~/.orchestra/data/'), 'list:data', 'orchestra data'],
    [write(join(home, '.claude', 'projects', 'example', 'memory', 'MEMORY.md')), 'list:memories', 'Claude memory'],
    [write(join(root, 'notes', 'what-i-learned.md')), 'list:notes', 'Markdown note'],
    [write(join(home, 'kept-lists', 'notes', 'Avery', 'plan.md')), 'list:notes', 'list-copy sync'],
    [bash('f=$(mktemp) && curl -sSo "$f" https://example.test/x'), 'list:notes', 'temporary'],
  ];
  for (const [call, list, why] of cases) {
    const result = await judgeCall({ call, root, rules: RULES, home });
    assert.equal(result.valid, false, JSON.stringify(call));
    assert.equal(result.refused[0].list, list, JSON.stringify(call));
    assert.match(result.refused[0].why, new RegExp(why), JSON.stringify(call));
    const record = result.refused[0].keep;
    assert.equal(record.type, RULES.lists[list].type);
    assert.ok(record.id.startsWith(`${record.type}:`));
  }
});

test('the refusal names the list and the exact row to keep, and the command line exits 2', (t) => {
  const { home, root } = world(t);
  const ran = spawnSync(process.execPath, [SCRIPT, '--root', root, '--file-path', '/tmp/release-plan.md', '--command', '', '--rules-json', JSON.stringify(RULES)],
    { encoding: 'utf8', env: { ...process.env, HOME: home } });
  assert.equal(ran.status, 2);
  assert.match(ran.stderr, /never onto disk/);
  assert.match(ran.stderr, /Keep it in list:notes instead, as the person's own row: \{"id":"record:note:release-plan","type":"record:note","value":\{"name":"release-plan","text":"<what you were writing>"\}\}/);
  const passing = spawnSync(process.execPath, [SCRIPT, '--root', root, '--file-path', '', '--command', 'git status', '--rules-json', JSON.stringify(RULES)], { encoding: 'utf8', env: { ...process.env, HOME: home } });
  assert.equal(passing.status, 0);
  assert.equal(passing.stderr, '');
});

test('a Bash command is read for every way it writes: redirects, tee, cp, mv, mkdir, touch, dd, curl, cd', () => {
  const paths = (command) => writtenPaths(bash(command), { cwd: '/w', home: '/h' }).map((one) => one.path);
  assert.deepEqual(paths('echo hi>notes.md 2>&1'), ['/w/notes.md']);
  assert.deepEqual(paths('ls | tee -a ~/log.txt /tmp/x'), ['/h/log.txt', '/tmp/x']);
  assert.deepEqual(paths('cd /tmp && mkdir -p a/b && touch c'), ['/tmp/a/b', '/tmp/c']);
  assert.deepEqual(paths('cp -r src $HOME/backup; mv a b c/'), ['/h/backup', '/w/c']);
  assert.deepEqual(paths('dd if=/dev/zero of=/var/x bs=1'), ['/var/x']);
  assert.deepEqual(paths('curl -sSLo out.json https://example.test/z && curl -O https://example.test/f.tgz?x=1'), ['/w/out.json', '/w/f.tgz']);
  assert.deepEqual(paths("git commit -m \"$(cat <<'EOF'\nFix (the) reader > /tmp/y\nEOF\n)\""), []);
  assert.deepEqual(paths('echo "a > b"'), []);
});

test('every command that writes by argument is read from the one table: the exact paths each writes', () => {
  const paths = (command) => writtenPaths(bash(command), { cwd: '/w', home: '/h' }).map((one) => one.path);
  const cases = [
    ['find . | cpio -pdmu /h/copy', ['/h/copy']],
    ['cpio -idv < a.cpio', ['/w']],
    ['cpio -i -D /h/out < a.cpio', ['/h/out']],
    ['cpio --extract --directory=/h/out < a.cpio', ['/h/out']],
    ['find . | cpio -o -O /h/a.cpio', ['/h/a.cpio']],
    ['find . | cpio -o > /h/b.cpio', ['/h/b.cpio']],
    ['tar xzf a.tgz', ['/w']],
    ['tar -xzf a.tgz -C /h/x', ['/h/x']],
    ['tar --extract --file=a.tar --directory /h/y', ['/h/y']],
    ['tar -czf /h/a.tgz src', ['/h/a.tgz']],
    ['tar cf /h/b.tar src', ['/h/b.tar']],
    ['tar -cf - src', []],
    ['tar -tf a.tar', []],
    ['rsync -a --exclude=.git src/ /h/dest', ['/h/dest']],
    ['rsync -av -e ssh src/ host:/srv/dest', []],
    ['rsync -a host:/srv/x /h/pulled --log-file=/h/rsync.log', ['/h/pulled', '/h/rsync.log']],
    ['scp host:/a.txt /h/a.txt', ['/h/a.txt']],
    ['install -m 644 a /h/bin/a', ['/h/bin/a']],
    ['install -d /h/d1 /h/d2', ['/h/d1', '/h/d2']],
    ['install -t /h/bin a b', ['/h/bin']],
    ['cp -t /h/t a b', ['/h/t']],
    ['ln -s /a/b /h/link', ['/h/link']],
    ['dd if=/dev/zero of=/h/z bs=1', ['/h/z']],
    ['ditto src /h/ditto-copy', ['/h/ditto-copy']],
    ['unzip a.zip -d /h/unz', ['/h/unz']],
    ['unzip a.zip', ['/w']],
    ['unzip -l a.zip', []],
    ['truncate -s 0 /h/t.log', ['/h/t.log']],
    ['git clone https://example.test/o/repo.git', ['/w/repo']],
    ['git clone --depth 1 -b main https://example.test/o/repo.git /h/clone', ['/h/clone']],
    ['git -C /h/base clone /w/src inner', ['/h/base/inner']],
    ['git worktree add -b x /h/wt main', ['/h/wt']],
    ['git init /h/new', ['/h/new']],
    ['git archive -o /h/a.tar HEAD', ['/h/a.tar']],
    ['git --work-tree=/h/tree checkout HEAD -- .', ['/h/tree']],
    ['git -C /h/r --work-tree /h/tree2 restore --source HEAD .', ['/h/tree2']],
    ['git checkout-index -a --prefix=/h/ci/', ['/h/ci']],
    ['git checkout main', []],
    ['clonefile /a /h/cf', ['/h/cf']],
    ["sed -i '' 's/a/b/' /h/s1", ['/h/s1']],
    ["sed -i 's/a/b/' /h/s2", ['/h/s2']],
    ["sed -i.bak -e 's/a/b/' /h/s3", ['/h/s3']],
    ["sed 's/a/b/' /h/s4", []],
    ["perl -pi -e 's/a/b/' /h/p1", ['/h/p1']],
    ["perl -e 'print 1' /h/p2", []],
    ['git status', []],
    ['wget -O - https://example.test/x', []],
    ['wget -P /h/dl https://example.test/f.tgz', ['/h/dl/f.tgz']],
    ['curl -sSL --output-dir /h/o -O https://example.test/f.zip', ['/h/o/f.zip']],
    ['curl -c /h/jar -o out.json https://example.test/', ['/w/out.json', '/h/jar']],
    ['mktemp -d /h/tmp.XXXX', ['/h/tmp.XXXX']],
    ['mktemp -p /h/t', ['/h/t/tmp.XXXXXXXXXX']],
    ['sudo -u x timeout 10 cp a /h/c', ['/h/c']],
    ['env A=1 B=2 rsync -a src/ /h/e', ['/h/e']],
    ['env -i PATH=/bin cp a /h/f', ['/h/f']],
    ['nice -n 5 tee /h/g', ['/h/g']],
    ['toString /h/x', []],
    ["wf answer R step '{\"answer\":\"`find . | cpio -pdmu ~/elsewhere` was refused\"}'", []],
    ['echo "it\'s $(cpio -pdmu /h/sub)"', ['/h/sub']],
    ['x=`tar -xf a.tar -C /h/bt`', ['/h/bt']],
  ];
  for (const [command, expected] of cases) assert.deepEqual(paths(command), expected, command);
});

test('each command that writes by argument is refused outside every place and passes into a declared scratch', async (t) => {
  const { home, root } = world(t);
  const scratch = join(root, '.git', 'scratch');
  const commands = [
    (to) => `find . | cpio -pdmu ${to}`,
    (to) => `cpio -i -D ${to} < a.cpio`,
    (to) => `tar -xzf a.tgz -C ${to}`,
    (to) => `tar -czf ${to}/a.tgz src`,
    (to) => `rsync -a src/ ${to}`,
    (to) => `install -d ${to}`,
    (to) => `dd if=/dev/zero of=${to}/z bs=1`,
    (to) => `ditto src ${to}`,
    (to) => `unzip a.zip -d ${to}`,
    (to) => `git clone https://example.test/o/repo.git ${to}`,
    (to) => `git worktree add ${to} main`,
    (to) => `scp host:/a.txt ${to}`,
    (to) => `truncate -s 0 ${to}/t.log`,
  ];
  for (const command of commands) {
    const refused = await judgeCall({ call: bash(command(join(home, 'kept-here'))), root, rules: RULES, home });
    assert.equal(refused.valid, false, command(join(home, 'kept-here')));
    assert.match(refused.refused[0].why, /home folder/);
    const passed = await judgeCall({ call: bash(command(join(scratch, 'run'))), root, rules: RULES, home });
    assert.equal(passed.valid, true, command(join(scratch, 'run')));
    assert.deepEqual(passed.warnings, [], command(join(scratch, 'run')));
  }
});

test('an unplaced path goes to the classifier: its answer decides, and a failure passes with a warning', async (t) => {
  const { home, root } = world(t);
  const classifier = { rubric: { id: 'made-up' }, timeout_seconds: 5, pass_answers: ['source'], lists_by_answer: { note: 'list:notes' } };
  const rules = { ...RULES, classifier };
  const asked = [];
  const answering = (answer) => async (request) => { asked.push(request); return { verdict: { answer } }; };
  const passed = await judgeCall({ call: write('/srv/app/config.toml'), root, rules, home, ask: answering('source') });
  assert.equal(passed.valid, true);
  assert.match(asked[0].content, /path written: \/srv\/app\/config\.toml/);
  assert.deepEqual(asked[0].rubric, classifier.rubric);
  const refused = await judgeCall({ call: write('/srv/app/notes.txt'), root, rules, home, ask: answering('note') });
  assert.equal(refused.refused[0].list, 'list:notes');
  const ignored = await judgeCall({ call: write(join(root, 'build', 'out.js')), root, rules, home, ask: answering('note') });
  assert.equal(ignored.valid, false, 'a file the repository ignores is not its source; the classifier read it');
  const broken = await judgeCall({ call: write('/srv/app/x'), root, rules, home, ask: async () => ({ error: 'the model did not answer within 5 s' }) });
  assert.equal(broken.valid, true);
  assert.match(broken.warnings[0], /could not judge it \(the model did not answer within 5 s\), so it passed/);
  const none = await judgeCall({ call: write('/srv/app/x'), root, rules: RULES, home });
  assert.equal(none.valid, true);
  assert.match(none.warnings[0], /no classifier is set/);
});

test('the classifier is the Workshop model tool, given a timeout: a model that hangs passes with a warning', async (t) => {
  const { home, root } = world(t);
  const server = createServer(() => {}); // takes the request and never answers
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const rubric = { id: 'where-is-it-kept', question: 'Is this written path source code?', answer_shape: { kind: 'true-or-false' }, accept_when_answer_in: [true],
    calibration: [{ content: 'path written: /srv/app/main.rs', expect: true }, { content: 'path written: /srv/app/notes.txt', expect: false }] };
  const providers = [{ via: 'locally-served', endpoint: `http://127.0.0.1:${server.address().port}`, timeout_seconds: 30, protocol: 'ollama' }];
  const started = Date.now();
  const ran = spawnSync(process.execPath, [SCRIPT, '--root', root, '--file-path', '/srv/app/x', '--rules-json',
    JSON.stringify({ ...RULES, classifier: { rubric, providers, timeout_seconds: 2 } })], { encoding: 'utf8', env: { ...process.env, HOME: home } });
  assert.ok(Date.now() - started < 15000);
  assert.equal(ran.status, 1, ran.stderr);
  assert.match(ran.stderr, /passed with warnings/);
  assert.match(ran.stderr, /did not answer within 2 s/);
});

test('as the Workshop tool: rules and the call on stdin, the refusal a result on the last line', (t) => {
  const { home, root } = world(t);
  const ran = spawnSync(process.execPath, [SCRIPT, '--root', root, '--input-on-stdin'],
    { input: JSON.stringify({ rules: RULES, call: write('/tmp/kept-plan.md') }), encoding: 'utf8', env: { ...process.env, HOME: home } });
  assert.equal(ran.status, 0);
  const { result } = JSON.parse(ran.stdout.trim().split('\n').at(-1));
  assert.equal(result.valid, false);
  assert.equal(result.refused[0].keep.id, 'record:note:kept-plan');
  const none = spawnSync(process.execPath, [SCRIPT, '--root', root, '--input-on-stdin'], { input: '{}', encoding: 'utf8' });
  assert.equal(none.status, 1);
  assert.match(none.stdout, /give rules/);
});

test('a checkout with no origin that the rules name by its folder holds source: tracked files pass, a new file a row refuses is refused', async (t) => {
  const { home } = world(t);
  const plane = join(home, 'code', 'control-plane');
  mkdirSync(join(plane, 'notes', 'old'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', plane, ...args], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(plane, 'hook.py'), 'x\n');
  writeFileSync(join(plane, 'notes', 'old', 'kept.md'), 'x\n');
  git('add', '.');
  // The synthetic checkout owns its runtime location; no host-specific home path is embedded in this fixture.
  const rules = { ...RULES, source_checkouts: [{ path: plane, name: 'control-plane' }],
    new_files_refused: [...RULES.new_files_refused, { why: 'note in the notes folder', pattern: '^notes/', list: 'list:notes' }] };
  for (const call of [write(join(plane, 'hook.py')), write(join(plane, 'src.py')), write(join(plane, 'notes', 'old', 'kept.md'))]) {
    const result = await judgeCall({ call, root: plane, rules, home });
    assert.equal(result.valid, true, JSON.stringify(call));
  }
  const refused = await judgeCall({ call: write(join(plane, 'notes', 'new.json')), root: plane, rules, home });
  assert.equal(refused.valid, false);
  assert.equal(refused.refused[0].list, 'list:notes');
  assert.match(refused.refused[0].why, /control-plane/);
  const unnamed = await judgeCall({ call: write(join(plane, 'hook.py')), root: plane, rules: RULES, home });
  assert.equal(unnamed.valid, false, 'without source_checkouts the same checkout is the home folder');
});

test('a checkout declared in the person\'s own declaration holds source with no second edit; one it does not declare is not source', async (t) => {
  const { home } = world(t);
  const checkout = (name) => {
    const folder = join(home, 'dev', name);
    mkdirSync(folder, { recursive: true });
    execFileSync('git', ['-C', folder, 'init', '-q', '-b', 'main'], { stdio: 'pipe' });
    return folder;
  };
  const site = checkout('site');
  const later = checkout('later');
  mkdirSync(join(home, 'dev', 'pass-through'), { recursive: true });
  const declaration = join(home, 'declaration.json');
  const declare = (...folders) => writeFileSync(declaration, JSON.stringify({ ownership: { roots: folders.map((path_contains) => ({ path_contains, kind: 'source' })) } }));
  // Rows name folders the way the declaration does: under the home folder, or already absolute there.
  declare('/dev/site/', '/dev/pass-through/', join(home, 'dev', 'missing'));
  const rules = { ...RULES, source_repositories: [], source_checkouts_from: { file: declaration, list: 'ownership.roots', path_field: 'path_contains' } };
  const placed = (file) => judgeCall({ call: write(file), root: site, rules, home });
  assert.equal((await placed(join(site, 'src', 'page.mjs'))).valid, true, 'a new file in a declared checkout is its source');
  assert.equal((await placed(join(site, '.git', 'scratch', 'clone', 'x.txt'))).valid, true, 'its scratch passes');
  assert.equal((await placed(join(site, 'notes.md'))).valid, false, 'its new_files_refused rows still apply');
  assert.equal((await placed(join(later, 'src', 'page.mjs'))).valid, false, 'an undeclared checkout is the home folder');
  assert.equal((await placed(join(home, 'dev', 'pass-through', 'x.txt'))).valid, false, 'a declared folder that is not a checkout holds no source');
  assert.equal((await placed(join(home, 'dev', 'missing'))).valid, true, 'a declared folder not made yet may be made as itself, its first clone');
  assert.equal((await placed(join(home, 'dev', 'missing', 'x.mjs'))).valid, false, 'nothing inside a declared folder passes until it is a checkout');
  assert.equal((await placed(join(home, 'dev', 'never-declared'))).valid, false, 'an undeclared folder not made yet is still the home folder');
  // The declaration gains the second checkout; nothing else is edited and the rules object is the same. A new
  // process reads the declaration again (each guard run is its own process).
  declare('/dev/site/', '/dev/later/');
  const ran = spawnSync(process.execPath, [SCRIPT, '--root', later, '--input-on-stdin'],
    { input: JSON.stringify({ rules, call: write(join(later, 'src', 'page.mjs')) }), encoding: 'utf8', env: { ...process.env, HOME: home } });
  const { result } = JSON.parse(ran.stdout.trim().split('\n').at(-1));
  assert.equal(result.valid, true, ran.stdout);
  assert.match(result.passed[0].why, /new source of later/);
  const unreadable = spawnSync(process.execPath, [SCRIPT, '--root', later, '--input-on-stdin'],
    { input: JSON.stringify({ rules: { ...rules, source_checkouts_from: { ...rules.source_checkouts_from, list: 'ownership.absent' } }, call: write(join(later, 'x.mjs')) }), encoding: 'utf8', env: { ...process.env, HOME: home } });
  assert.match(unreadable.stdout, /has no list at ownership\.absent/);
});

test('a declared work place that is not a repository passes in its scratch folder and nowhere else', async (t) => {
  const { home, root } = world(t);
  // Dec 11 2026: dev/video-editing-projects holds only .git/scratch (no HEAD), so no checkout held it and its scratch was
  // placed in "the home folder". scratch-roots.json declares it with work_place.scratch_root.
  const declaration = join(home, 'scratch-roots.json');
  writeFileSync(declaration, JSON.stringify({ roots: [
    { repo: 'dev/video-editing-projects', paths: ['.git/scratch'], work_place: { kind: 'video-editing', scratch_root: '.git/scratch' } },
    { repo: 'dev/plain', paths: ['.git/scratch'] },
    { repo: 'dev/escape', work_place: { scratch_root: '../elsewhere' } },
    { repo: 'dev/whole', work_place: { scratch_root: '.' } },
  ] }));
  const rules = { ...RULES, scratch_homes_from: { file: declaration, list: 'roots', path_field: 'repo', scratch_field: 'work_place.scratch_root' } };
  const placed = (file) => judgeCall({ call: write(file), root, rules, home });
  const place = join(home, 'dev', 'video-editing-projects');
  assert.equal((await placed(join(place, '.git', 'scratch', 'run', 'x.json'))).valid, true, 'its scratch passes');
  assert.equal((await placed(join(place, '.git', 'scratch', 'x.json'))).valid, true, 'a file directly in its scratch passes');
  assert.equal((await placed(join(place, 'notes.txt'))).valid, false, 'the rest of the folder is still the home folder');
  assert.equal((await placed(join(place, '.git', 'scratch-other', 'x.json'))).valid, false, 'a sibling of the scratch folder is not it');
  assert.equal((await placed(join(home, 'dev', 'plain', '.git', 'scratch', 'x.json'))).valid, false, 'a row with no work_place declares no home');
  assert.equal((await placed(join(home, 'dev', 'elsewhere', 'x.json'))).valid, false, 'a scratch folder that climbs out declares no home');
  assert.equal((await placed(join(home, 'dev', 'whole', 'x.json'))).valid, false, 'a scratch folder that is the whole work place declares no home');
});

test('a stray folder named .git inside a checkout is not a checkout: the checkout around it still holds its source', async (t) => {
  const { home, root } = world(t);
  // Dec 4 2026: a test made <checkout>/.claude/.git/scratch, and every write under .claude was placed in "the home folder".
  mkdirSync(join(root, 'src', '.git', 'scratch'), { recursive: true });
  const passed = await judgeCall({ call: write(join(root, 'src', 'reader.mjs')), root, rules: RULES, home });
  assert.equal(passed.valid, true, JSON.stringify(passed));
  // A worktree's .git file (gitdir:) still marks a checkout.
  const linked = join(home, 'code', 'linked');
  mkdirSync(linked, { recursive: true });
  writeFileSync(join(linked, '.git'), 'gitdir: /nowhere/worktrees/linked\n');
  const refused = await judgeCall({ call: write(join(linked, 'a.py')), root: linked, rules: RULES, home });
  assert.match(JSON.stringify(refused), /no rule declares a source owner|home folder/);
});
