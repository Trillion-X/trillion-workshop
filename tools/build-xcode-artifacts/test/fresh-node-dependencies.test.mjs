import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fastfile = fileURLToPath(new URL('../fastlane/fastlane/Fastfile', import.meta.url));
const prelude = `
require 'json'
def default_platform(*args); end
def platform(*args); yield; end
def lane(*args, &block); end
load ARGV.shift
app = ARGV.shift
`;
function fixture(t, lock = true) {
  const app = realpathSync(mkdtempSync(join(tmpdir(), 'xcode-dependencies-')));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  if (lock) {
    writeFileSync(join(app, 'package.json'), '{"name":"dependency-fixture","version":"1.0.0","private":true}\n');
    writeFileSync(join(app, 'package-lock.json'), JSON.stringify({
      name: 'dependency-fixture', version: '1.0.0', lockfileVersion: 3,
      packages: { '': { name: 'dependency-fixture', version: '1.0.0' } },
    }));
  }
  writeFileSync(join(app, 'source.txt'), 'source stays unchanged');
  return app;
}
function run(app, code) {
  return spawnSync('ruby', ['-e', prelude + code, fastfile, app], { encoding: 'utf8', timeout: 30_000 });
}
function passes(done) {
  assert.equal(done.error, undefined);
  assert.equal(done.status, 0, done.stderr + done.stdout);
}

test('an app without a lock file does not prepare or install dependencies', t => {
  const app = fixture(t, false);
  passes(run(app, `
with_fresh_node_dependencies(app) { raise 'must not install' }
raise 'created work' if File.exist?(File.join(app, '.build'))
`));
});

test('late metadata in the retired tree never reaches the installer', t => {
  const app = fixture(t);
  mkdirSync(join(app, 'node_modules/vendor/dist'), { recursive: true });
  writeFileSync(join(app, 'node_modules/vendor/dist/.DS_Store'), 'initial metadata');
  passes(run(app, `
calls = 0
with_fresh_node_dependencies(app) do
  calls += 1
  raise 'old modules still exposed' if File.exist?('node_modules')
  old = Dir.glob(File.join(app, '.build/npm-ci-*/node_modules/vendor/dist')).fetch(0)
  File.write(File.join(old, '.DS_Store'), 'late metadata')
  FileUtils.mkdir_p('node_modules/new')
  File.write('node_modules/new/value', 'new dependencies')
end
raise 'wrong calls' unless calls == 1
raise 'new dependencies lost' unless File.read(File.join(app, 'node_modules/new/value')) == 'new dependencies'
raise 'cache not retired' unless Dir.glob(File.join(app, '.build/npm-ci-*')).empty?
`));
  assert.equal(readFileSync(join(app, 'source.txt'), 'utf8'), 'source stays unchanged');
});

test('a failed install retains the old cache and the partial install separately', t => {
  const app = fixture(t);
  mkdirSync(join(app, 'node_modules'), { recursive: true });
  writeFileSync(join(app, 'node_modules/old'), 'old dependencies');
  passes(run(app, `
begin
  with_fresh_node_dependencies(app) do
    FileUtils.mkdir_p('node_modules')
    File.write('node_modules/partial', 'partial dependencies')
    raise 'actual installation failed'
  end
  raise 'failure swallowed'
rescue RuntimeError => error
  raise unless error.message == 'actual installation failed'
end
old = Dir.glob(File.join(app, '.build/npm-ci-*/node_modules/old')).fetch(0)
raise 'old cache lost' unless File.read(old) == 'old dependencies'
raise 'partial install overwritten' unless File.read(File.join(app, 'node_modules/partial')) == 'partial dependencies'
`));
});

test('a missing dependency tree installs once', t => {
  const app = fixture(t);
  passes(run(app, `
calls = 0
with_fresh_node_dependencies(app) { calls += 1 }
raise 'wrong calls' unless calls == 1
`));
});

test('a dependency symlink is retired without following or deleting its target', t => {
  const app = fixture(t);
  const outside = fixture(t, false);
  symlinkSync(outside, join(app, 'node_modules'));
  passes(run(app, `
with_fresh_node_dependencies(app) do
  raise 'old link remains' if File.symlink?('node_modules')
  FileUtils.mkdir_p('node_modules')
end
`));
  assert.equal(readFileSync(join(outside, 'source.txt'), 'utf8'), 'source stays unchanged');
});

test('an aliased work folder refuses before installation or moving dependencies', t => {
  const app = fixture(t);
  const outside = fixture(t, false);
  symlinkSync(outside, join(app, '.build'));
  mkdirSync(join(app, 'node_modules'));
  writeFileSync(join(app, 'node_modules/old'), 'old dependencies');
  const done = run(app, `with_fresh_node_dependencies(app) { raise 'installer ran' }`);
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /work folder must be a physical directory/);
  assert.equal(readFileSync(join(app, 'node_modules/old'), 'utf8'), 'old dependencies');
  assert.equal(readFileSync(join(outside, 'source.txt'), 'utf8'), 'source stays unchanged');
});

test('a cleanup error preserves a successful install and its retired cache', t => {
  const app = fixture(t);
  passes(run(app, `
with_fresh_node_dependencies(app) do
  FileUtils.mkdir_p('node_modules')
  File.write('node_modules/new', 'completed')
  def FileUtils.remove_entry_secure(path); raise Errno::ENOTEMPTY, path; end
end
raise 'completed install lost' unless File.read(File.join(app, 'node_modules/new')) == 'completed'
raise 'recovery path lost' unless Dir.glob(File.join(app, '.build/npm-ci-*')).length == 1
`));
});

test('the owner runs actual npm ci on a fresh tree with a dependency-free lock', t => {
  const app = fixture(t);
  mkdirSync(join(app, 'node_modules/vendor/dist'), { recursive: true });
  writeFileSync(join(app, 'node_modules/vendor/dist/.DS_Store'), 'metadata');
  passes(run(app, `
with_fresh_node_dependencies(app) do
  raise 'npm ci failed' unless system('npm', 'ci', '--no-audit', '--no-fund', '--ignore-scripts')
end
`));
  assert.equal(readFileSync(join(app, 'source.txt'), 'utf8'), 'source stays unchanged');
});
