import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fastfile = fileURLToPath(new URL('../fastlane/fastlane/Fastfile', import.meta.url));
const places = JSON.parse(readFileSync(new URL('../build/mac-release-places.json', import.meta.url), 'utf8'));
const admissionSeconds = 900;
// The real failed archive reached its macro error in seven seconds. This
// separate, tiny project has no downloaded package or signing work; allow two
// fresh compiler runs plus setup within one bounded ten-minute worker. The
// production release's existing phase and admission limits are unchanged.
const workerSeconds = 600;
const callerTimeoutMs = (admissionSeconds + workerSeconds + 30) * 1000;
const keepJson = (path, value) => {
  writeFileSync(path + '.next', JSON.stringify(value, null, 2) + '\n');
  renameSync(path + '.next', path);
};

test('real TaskLocal expansion succeeds with inherited flags and the same enforced outer sandbox',
  { skip: process.platform !== 'darwin', timeout: callerTimeoutMs + 30_000 }, t => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'contained swift plugin fixture ')));
  // Retain this small fixture and every log on success or failure. In
  // particular, a caller timeout cannot delete inputs from an uncertain group.
  mkdirSync(join(folder, 'fastlane'));
  mkdirSync(join(folder, 'Sources'));
  const proofPath = process.env.TRILLION_SWIFT_PLUGIN_PROOF || join(folder, 'proof.json');
  const ownerPath = proofPath.replace(/\.json$/, '') + '.owner.json';
  writeFileSync(join(folder, 'Sources', 'main.swift'), `
import Foundation
import Darwin

enum FixtureValue {
    @TaskLocal static var current: Int = 0
}

#if PRESERVED_SWIFT_SETTING
let inheritedSetting = true
#else
#error("The inherited project Swift setting was lost")
#endif

let library = dlopen("/usr/lib/system/libsystem_sandbox.dylib", RTLD_LAZY)!
let check = unsafeBitCast(dlsym(library, "sandbox_check")!,
    to: (@convention(c) (Int32, UnsafePointer<CChar>?, Int32) -> Int32).self)
let outerSandbox = check(getpid(), nil, 0) == 1
precondition(outerSandbox, "The enforced outer sandbox must remain active")
FixtureValue.$current.withValue(42) {
    let value: [String: Any] = ["task_value": FixtureValue.current,
        "inherited_swift_setting": inheritedSetting, "outer_sandboxed": outerSandbox]
    let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    print(String(data: data, encoding: .utf8)!)
}
`);
  writeFileSync(join(folder, 'project.json'), JSON.stringify({
    name: 'ContainedSwiftPluginFixture',
    settings: { base: { SWIFT_VERSION: '5.0', SWIFT_OPTIMIZATION_LEVEL: '-Onone',
      OTHER_SWIFT_FLAGS: '$(inherited) -DPRESERVED_SWIFT_SETTING', CODE_SIGNING_ALLOWED: 'NO' } },
    targets: { ContainedSwiftPluginFixture: { type: 'tool', platform: 'macOS', sources: ['Sources'] } },
  }, null, 2) + '\n');
  writeFileSync(join(folder, 'fastlane', 'Fastfile'), String.raw`
require 'json'
require 'open3'
require 'time'
require 'digest'
import ENV.fetch('TRILLION_SWIFT_PLUGIN_SOURCE_FASTFILE')

platform :mac do
  lane :prove_contained_swift_plugins do
    root = ENV.fetch('TRILLION_SWIFT_PLUGIN_FIXTURE')
    proof_file = ENV.fetch('TRILLION_SWIFT_PLUGIN_PROOF')
    environment_before = ENV.to_h
    proof = { state: 'running', phase: 'check-outer-sandbox', started_at: Time.now.utc.iso8601,
      fixture: root, inside_before: mac_release_inside_sandbox?,
      production_source_sha256: Digest::SHA256.file(ENV.fetch('TRILLION_SWIFT_PLUGIN_SOURCE_FASTFILE')).hexdigest,
      swift_source_sha256: Digest::SHA256.file(File.join(root, 'Sources', 'main.swift')).hexdigest,
      project_source_sha256: Digest::SHA256.file(File.join(root, 'project.json')).hexdigest }
    keep = lambda do
      proof[:observed_at] = Time.now.utc.iso8601
      File.write(proof_file + '.next', JSON.pretty_generate(proof))
      File.rename(proof_file + '.next', proof_file)
    end
    command = lambda do |name, arguments|
      prefix = proof_file.sub(/\.json$/, '') + '-' + name.to_s
      entry = { command: arguments, state: 'running', started_at: Time.now.utc.iso8601,
        stdout_path: prefix + '.stdout.log', stderr_path: prefix + '.stderr.log',
        stdout_bytes: 0, stderr_bytes: 0, elapsed_seconds: 0 }
      proof[name] = entry
      proof[:phase] = name.to_s
      began = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      keep.call
      File.open(entry[:stdout_path], 'wb') do |out_file|
        File.open(entry[:stderr_path], 'wb') do |err_file|
          # Ruby treats a sole string as a command line. The executable/argv0
          # form preserves the actual program path even when it contains spaces.
          Open3.popen3([arguments.fetch(0), arguments.fetch(0)], *arguments.drop(1)) do |input, output, error, waiter|
            input.close
            entry[:pid] = waiter.pid
            streams = { output => [out_file, :stdout_bytes], error => [err_file, :stderr_bytes] }
            until streams.empty?
              ready = IO.select(streams.keys, nil, nil, 1)
              (ready ? ready.first : []).each do |stream|
                begin
                  bytes = stream.read_nonblock(16_384)
                  destination, count = streams.fetch(stream)
                  destination.write(bytes)
                  destination.flush
                  entry[count] += bytes.bytesize
                rescue IO::WaitReadable
                  next
                rescue EOFError
                  streams.delete(stream)
                end
              end
              entry[:elapsed_seconds] = Process.clock_gettime(Process::CLOCK_MONOTONIC) - began
              keep.call
            end
            status = waiter.value
            entry[:exit] = status.exitstatus
            entry[:signal] = status.termsig
          end
        end
      end
      entry[:state] = 'ended'
      entry[:finished_at] = Time.now.utc.iso8601
      entry[:elapsed_seconds] = Process.clock_gettime(Process::CLOCK_MONOTONIC) - began
      entry[:stdout_sha256] = Digest::SHA256.file(entry[:stdout_path]).hexdigest
      entry[:stderr_sha256] = Digest::SHA256.file(entry[:stderr_path]).hexdigest
      keep.call
      entry
    end
    output_of = lambda { |entry| File.read(entry[:stdout_path]) + File.read(entry[:stderr_path]) }
    begin
      keep.call
      raise 'The existing enforced outer sandbox is required' unless proof[:inside_before]
      version = command.call(:swift_version, ['/usr/bin/xcrun', 'swiftc', '--version'])
      raise output_of.call(version) unless version[:exit] == 0
      version = command.call(:xcode_version, ['/usr/bin/xcrun', 'xcodebuild', '-version'])
      raise output_of.call(version) unless version[:exit] == 0
      support = command.call(:compiler_help, ['/usr/bin/xcrun', 'swiftc', '-help-hidden'])
      raise 'The selected compiler did not advertise the supported subprocess option' unless support[:exit] == 0 && output_of.call(support).match?(/^\s*-disable-sandbox(?:\s|$)/)
      proof[:phase] = 'generate-local-project'
      keep.call
      run_xcodegen('generate', '--spec', File.join(root, 'project.json'), '--project-root', root, '--project', root)
      base = ['/usr/bin/xcrun', 'xcodebuild', '-project', File.join(root, 'ContainedSwiftPluginFixture.xcodeproj'),
        '-scheme', 'ContainedSwiftPluginFixture', '-configuration', 'Release', 'CODE_SIGNING_ALLOWED=NO',
        '-IDEPackageSupportDisableManifestSandbox=YES']
      original = 'CURRENT_PROJECT_VERSION=1'
      proof[:default_arguments_before] = mac_release_compiler_arguments(original)
      raise 'The default argument path changed' unless proof[:default_arguments_before] == original
      with_mac_release_manifest_support do
        baseline = command.call(:baseline, base + ['-derivedDataPath', File.join(root, 'BaselineDerivedData')] + Shellwords.split(original) + ['build'])
        failure = output_of.call(baseline)
        raise 'The baseline did not reproduce the nested Swift plugin refusal' if baseline[:exit] == 0 ||
          !failure.include?('sandbox_apply: Operation not permitted') || !failure.include?('TaskLocalMacro')
        proof[:scoped_arguments] = mac_release_compiler_arguments(original)
        scoped = Shellwords.split(proof[:scoped_arguments])
        expected = 'OTHER_SWIFT_FLAGS=$(inherited) -disable-sandbox'
        raise 'The actual release helper did not select exactly the supported inherited compiler setting' unless scoped == Shellwords.split(original) + [expected]
        corrected = command.call(:corrected, base + ['-derivedDataPath', File.join(root, 'CorrectedDerivedData')] + scoped + ['build'])
        raise output_of.call(corrected) unless corrected[:exit] == 0
        proof[:inside_during] = mac_release_inside_sandbox?
        binary = File.join(root, 'CorrectedDerivedData', 'Build', 'Products', 'Release', 'ContainedSwiftPluginFixture')
        result = command.call(:run_fixture, [binary])
        raise output_of.call(result) unless result[:exit] == 0
        proof[:consumer] = JSON.parse(File.read(result[:stdout_path]))
      end
      proof[:default_arguments_after] = mac_release_compiler_arguments(original)
      proof[:inside_after] = mac_release_inside_sandbox?
      proof[:environment_unchanged] = ENV.to_h == environment_before
      raise 'The release helper changed the default arguments or inherited outer sandbox' unless
        proof[:default_arguments_after] == original && proof[:inside_during] && proof[:inside_after]
      raise 'The release helper changed process environment' unless proof[:environment_unchanged]
      raise 'The real macro output or inherited project setting was lost' unless
        proof[:consumer] == { 'task_value' => 42, 'inherited_swift_setting' => true, 'outer_sandboxed' => true }
      proof[:phase], proof[:state] = 'completed', 'completed'
    rescue Exception => error
      proof[:state] = 'failed'
      proof[:failure] = { class: error.class.name, message: error.message }
      raise
    ensure
      keep.call
    end
  end
end
`);
  const owner = { state: 'running', started_at: new Date().toISOString(), fixture: folder, proof_path: proofPath,
    worker_seconds: workerSeconds, admission_seconds: admissionSeconds, caller_timeout_ms: callerTimeoutMs };
  keepJson(ownerPath, owner);
  const began = performance.now();
  const result = spawnSync('/usr/bin/python3', ['-I', '-S', '-B', join(homedir(), places.admission),
    '--timeout-seconds', String(workerSeconds), '--admission-timeout-seconds', String(admissionSeconds), '--',
    'fastlane', 'mac', 'prove_contained_swift_plugins'], {
    cwd: folder, env: { ...process.env, FASTLANE_SKIP_UPDATE_CHECK: '1',
      TRILLION_SWIFT_PLUGIN_SOURCE_FASTFILE: fastfile, TRILLION_SWIFT_PLUGIN_FIXTURE: folder,
      TRILLION_SWIFT_PLUGIN_PROOF: proofPath },
    encoding: 'utf8', timeout: callerTimeoutMs, maxBuffer: 2 * 1024 * 1024,
  });
  Object.assign(owner, { state: 'returned', finished_at: new Date().toISOString(),
    elapsed_seconds: (performance.now() - began) / 1000, exit: result.status, signal: result.signal,
    error: result.error ? { code: result.error.code, message: result.error.message } : null,
    stdout: result.stdout, stderr: result.stderr });
  keepJson(ownerPath, owner);
  t.diagnostic('Native owner: ' + ownerPath + '; actual compiler progress: ' + proofPath + '; retained fixture: ' + folder);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr || '', /worker_exit=0 process_group_stopped=true/);
  const proof = JSON.parse(readFileSync(proofPath, 'utf8'));
  const outputOf = entry => readFileSync(entry.stdout_path, 'utf8') + readFileSync(entry.stderr_path, 'utf8');
  assert.equal(proof.state, 'completed');
  assert.equal(proof.production_source_sha256, createHash('sha256').update(readFileSync(fastfile)).digest('hex'));
  assert.notEqual(proof.baseline.exit, 0);
  assert.match(outputOf(proof.baseline), /sandbox_apply: Operation not permitted/);
  assert.match(outputOf(proof.baseline), /TaskLocalMacro/);
  assert.equal(proof.corrected.exit, 0, outputOf(proof.corrected));
  assert.equal(proof.run_fixture.exit, 0, outputOf(proof.run_fixture));
  assert.deepEqual(proof.consumer, { task_value: 42, inherited_swift_setting: true, outer_sandboxed: true });
  assert.equal(proof.default_arguments_before, proof.default_arguments_after);
  assert.equal(proof.inside_before, true);
  assert.equal(proof.inside_during, true);
  assert.equal(proof.inside_after, true);
  assert.equal(proof.environment_unchanged, true);
  owner.validation = { ok: true, checked_at: new Date().toISOString() };
  keepJson(ownerPath, owner);
});
