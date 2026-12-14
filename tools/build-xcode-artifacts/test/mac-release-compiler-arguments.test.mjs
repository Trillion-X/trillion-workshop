import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../fastlane/fastlane/Fastfile', import.meta.url), 'utf8');
const begin = source.indexOf('def mac_release_compiler_arguments(arguments)\n');
const end = source.indexOf("\n# Fastlane's own build-settings reader", begin);
assert.ok(begin >= 0 && end > begin, 'Read the production helper, not a test reimplementation');
const helper = source.slice(begin, end);
const native = { skip: process.platform !== 'darwin' };

function exercise(body) {
  const script = `require 'json'\nrequire 'shellwords'\nrequire 'open3'\n${helper}\n${body}\n`;
  const result = spawnSync('ruby', ['-e', script], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

test('default and uncontained release arguments are byte-preserved without a compiler probe', native, () => {
  const proof = exercise(`
    def Open3.capture2e(*); raise 'The default path must not probe or change a compiler'; end
    before = ENV.to_h
    input = 'CURRENT_PROJECT_VERSION=42 OTHER_CODE_SIGN_FLAGS=--keychain\\ with\\ spaces'
    results = [nil, false].map do |value|
      Thread.current[:mac_release_inside_sandbox] = value
      [mac_release_compiler_arguments(input), Thread.current[:mac_release_inside_sandbox]]
    end
    puts JSON.generate(input: input, results: results, environment_unchanged: ENV.to_h == before)
  `);
  assert.deepEqual(proof.results, [[proof.input, null], [proof.input, false]]);
  assert.equal(proof.environment_unchanged, true);
});

test('the supported contained compiler setting preserves inherited and unrelated arguments', native, () => {
  const proof = exercise(`
    calls = []
    Open3.define_singleton_method(:capture2e) do |*arguments|
      calls << arguments
      ["  -disable-sandbox  Disable sandboxing for subprocesses\\n", Struct.new(:success?).new(true)]
    end
    Thread.current[:mac_release_inside_sandbox] = true
    before = ENV.to_h
    input = ['CURRENT_PROJECT_VERSION=42', 'OTHER_CODE_SIGN_FLAGS=--keychain /tmp/keychain with spaces'].shelljoin
    output = mac_release_compiler_arguments(input)
    puts JSON.generate(input: Shellwords.split(input), output: Shellwords.split(output), calls: calls,
      scope_unchanged: Thread.current[:mac_release_inside_sandbox] == true, environment_unchanged: ENV.to_h == before)
  `);
  assert.deepEqual(proof.calls, [['/usr/bin/xcrun', 'swiftc', '-help-hidden']]);
  assert.deepEqual(proof.output, [...proof.input, 'OTHER_SWIFT_FLAGS=$(inherited) -disable-sandbox']);
  assert.equal(proof.scope_unchanged, true);
  assert.equal(proof.environment_unchanged, true);
});

test('missing, misleading, or unsuccessful compiler support leaves the original arguments unchanged', native, () => {
  const proof = exercise(`
    Thread.current[:mac_release_inside_sandbox] = true
    input = 'CURRENT_PROJECT_VERSION=42'
    cases = [["  -other-option\\n", true], ["A description mentions -disable-sandbox but declares no option\\n", true],
      ["  -disable-sandbox\\n", false], ["  -disable-sandboxing\\n", true]]
    results = cases.map do |help, successful|
      Open3.define_singleton_method(:capture2e) { |*| [help, Struct.new(:success?).new(successful)] }
      mac_release_compiler_arguments(input)
    end
    puts JSON.generate(input: input, results: results)
  `);
  assert.deepEqual(proof.results, Array(4).fill(proof.input));
});

test('an unavailable or unreadable compiler probe preserves the default configuration', native, () => {
  const proof = exercise(`
    Thread.current[:mac_release_inside_sandbox] = true
    input = 'CURRENT_PROJECT_VERSION=42'
    results = [Errno::ENOENT, IOError].map do |failure|
      Open3.define_singleton_method(:capture2e) { |*| raise failure, 'unavailable probe' }
      mac_release_compiler_arguments(input)
    end
    puts JSON.generate(input: input, results: results)
  `);
  assert.deepEqual(proof.results, [proof.input, proof.input]);
});

test('an explicit caller-owned Swift setting is refused instead of overwritten', native, () => {
  const proof = exercise(`
    Thread.current[:mac_release_inside_sandbox] = true
    Open3.define_singleton_method(:capture2e) { |*| ["  -disable-sandbox\\n", Struct.new(:success?).new(true)] }
    input = ['CURRENT_PROJECT_VERSION=42', 'OTHER_SWIFT_FLAGS=-DCALLER_SETTING -some-value'].shelljoin
    begin
      mac_release_compiler_arguments(input)
      raise 'The caller-owned setting was overwritten'
    rescue RuntimeError => error
      puts JSON.generate(error: error.message, input: Shellwords.split(input), scope: Thread.current[:mac_release_inside_sandbox])
    end
  `);
  assert.match(proof.error, /already supplies OTHER_SWIFT_FLAGS/);
  assert.deepEqual(proof.input, ['CURRENT_PROJECT_VERSION=42', 'OTHER_SWIFT_FLAGS=-DCALLER_SETTING -some-value']);
  assert.equal(proof.scope, true);
});
