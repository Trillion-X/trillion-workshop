import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
`;
function ruby(code, env = process.env, args = []) {
  const done = spawnSync('ruby', ['-e', prelude + code, fastfile, ...args],
    { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(done.error, undefined);
  assert.equal(done.status, 0, done.stderr + done.stdout);
  return JSON.parse(done.stdout);
}
function withoutUser() {
  const env = { ...process.env, LOGNAME: 'this-is-not-the-os-account' };
  delete env.USER;
  return env;
}

test('the actual lane uses the OS account only for XcodeGen when USER is absent', () => {
  const result = ruby(`
def sh(*args, **options)
  { args: args, options: options, user: ENV.fetch('USER'), actual: Etc.getpwuid(Process.euid).name }
end
answer = run_xcodegen('dump', '--type', 'parsed-json', log: false)
puts JSON.generate({ answer: answer, user_after: ENV.key?('USER') })
`, withoutUser());
  assert.equal(result.answer.user, result.answer.actual);
  assert.notEqual(result.answer.user, 'this-is-not-the-os-account');
  assert.deepEqual(result.answer.args, ['xcodegen', 'dump', '--type', 'parsed-json']);
  assert.deepEqual(result.answer.options, { log: false });
  assert.equal(result.user_after, false);
});

test('an explicit USER stays unchanged, including after XcodeGen fails', () => {
  const result = ruby(`
def sh(*args, **options)
  raise 'changed explicit user' unless ENV.fetch('USER') == 'explicit-project-user'
  raise 'xcodegen failed'
end
begin
  run_xcodegen('generate')
rescue RuntimeError => error
  raise unless error.message == 'xcodegen failed'
end
puts JSON.generate({ user_after: ENV.fetch('USER') })
`, { ...process.env, USER: 'explicit-project-user' });
  assert.equal(result.user_after, 'explicit-project-user');
});

test('a blank USER gets a temporary OS account and returns to blank after failure', () => {
  const result = ruby(`
def sh(*args, **options)
  raise 'missing account' unless ENV.fetch('USER') == Etc.getpwuid(Process.euid).name
  raise 'xcodegen failed'
end
begin
  run_xcodegen('generate')
rescue RuntimeError => error
  raise unless error.message == 'xcodegen failed'
end
puts JSON.generate({ user_after: ENV.fetch('USER') })
`, { ...process.env, USER: '' });
  assert.equal(result.user_after, '');
});

test('real XcodeGen refuses the missing value and the same lane generates the project with its OS fallback',
  { skip: process.platform !== 'darwin' }, t => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'xcodegen user fixture ')));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'Sources'));
  writeFileSync(join(folder, 'Sources/main.swift'), 'print("username fixture")\n');
  const spec = join(folder, 'project.json');
  writeFileSync(spec, JSON.stringify({
    name: 'UsernameFixture',
    targets: { UsernameFixture: { type: 'tool', platform: 'macOS', sources: ['Sources'] } },
  }));
  const args = ['generate', '--spec', spec, '--project-root', folder, '--project', folder];
  const env = withoutUser();
  const failed = spawnSync('xcodegen', args, { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(failed.error, undefined);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stdout + failed.stderr, /Couldn't find current username/);
  const result = ruby(`
require 'open3'
def sh(*args, **options)
  output, status = Open3.capture2e(*args)
  output.force_encoding(Encoding::UTF_8)
  raise output unless status.success?
  output
end
answer = run_xcodegen(*ARGV)
puts JSON.generate({ output: answer, user_after: ENV.key?('USER') })
`, env, args);
  assert.equal(result.user_after, false);
  const project = join(folder, 'UsernameFixture.xcodeproj/project.pbxproj');
  assert.ok(existsSync(project));
  assert.match(readFileSync(project, 'utf8'), /PBXNativeTarget/);
  assert.match(result.output, /Created project|Generating project/);
});
