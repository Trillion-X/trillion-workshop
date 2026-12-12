import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fastfile = fileURLToPath(new URL('../fastlane/fastlane/Fastfile', import.meta.url));
const places = JSON.parse(readFileSync(new URL('../build/mac-release-places.json', import.meta.url), 'utf8'));
const flag = '-IDEPackageSupportDisableManifestSandbox=YES';

// The first measured gate spent 254, 171 and 171 seconds in its three Xcode
// calls, then reached Gym configuration as the 600-second worker limit expired.
// Give the measured 596 seconds of Xcode work a bounded 900-second worker
// allowance for setup and assertions; preserve the 900-second admission wait.
// Cleanup can take longer than the caller's additional allowance: a caller timeout is still
// a failure, and never proves that the native owner's cleanup is complete.
const admissionSeconds = 900;
const workerSeconds = 900;
const callerTimeoutMs = (admissionSeconds + workerSeconds + 30) * 1000;
const testTimeoutMs = callerTimeoutMs + 30_000;
const keepJson = (path, value) => {
  writeFileSync(path + '.next', JSON.stringify(value, null, 2) + '\n');
  renameSync(path + '.next', path);
};

test('the admitted real Xcode resolver keeps its outer sandbox and scopes only the manifest option',
  { skip: process.platform !== 'darwin', timeout: testTimeoutMs }, t => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'contained manifest fixture ')));
  let cleanupConfirmed = false;
  // Failed or uncertain work keeps its fixture as well as its log. A timeout
  // must not remove files from a process group the native owner could not stop.
  t.after(() => { if (cleanupConfirmed) rmSync(folder, { recursive: true, force: true }); });
  const proofPath = process.env.TRILLION_CONTAINED_MANIFEST_PROOF || join(folder, 'proof.json');
  const ownerPath = proofPath.replace(/\.json$/, '') + '.owner.json';
  mkdirSync(join(folder, 'fastlane'));
  mkdirSync(join(folder, 'Sources'));
  mkdirSync(join(folder, 'FixtureDependency', 'Sources', 'FixtureDependency'), { recursive: true });
  writeFileSync(join(folder, 'Sources', 'main.swift'), 'import FixtureDependency\nprint(fixtureValue)\n');
  writeFileSync(join(folder, 'FixtureDependency', 'Sources', 'FixtureDependency', 'Value.swift'),
    'public let fixtureValue = "contained manifest"\n');
  // The manifest itself verifies the surviving outer sandbox. Its evidence is
  // local to this temporary fixture; no dependency fetch or signing is needed.
  const manifestProof = JSON.stringify(join(folder, 'FixtureDependency', 'sandbox-proof.json'));
  writeFileSync(join(folder, 'FixtureDependency', 'Package.swift'), `// swift-tools-version:5.9
import PackageDescription
import Foundation
import Darwin
let sandboxLibrary = dlopen("/usr/lib/system/libsystem_sandbox.dylib", RTLD_LAZY)!
let sandboxCheck = unsafeBitCast(dlsym(sandboxLibrary, "sandbox_check")!,
    to: (@convention(c) (Int32, UnsafePointer<CChar>?, Int32) -> Int32).self)
precondition(sandboxCheck(getpid(), nil, 0) == 1, "The enforced outer sandbox must remain active")
let proof = URL(fileURLWithPath: ${manifestProof})
try! "{\\"sandboxed\\":true}".write(to: proof, atomically: true, encoding: .utf8)
let package = Package(name: "FixtureDependency", products: [.library(name: "FixtureDependency", targets: ["FixtureDependency"])],
    targets: [.target(name: "FixtureDependency")])
`);
  writeFileSync(join(folder, 'project.json'), JSON.stringify({
    name: 'ContainedManifestFixture',
    packages: { FixtureDependency: { path: 'FixtureDependency' } },
    targets: { ContainedManifestFixture: {
      type: 'tool', platform: 'macOS', sources: ['Sources'],
      dependencies: [{ package: 'FixtureDependency' }],
    } },
  }));
  writeFileSync(join(folder, 'fastlane', 'Fastfile'), `
require 'json'
require 'open3'
require 'time'
require 'gym'
import ENV.fetch('TRILLION_TEST_SOURCE_FASTFILE')

platform :mac do
  lane :prove_contained_manifest do
    root = ENV.fetch('TRILLION_MANIFEST_FIXTURE_ROOT')
    proof_file = ENV.fetch('TRILLION_MANIFEST_PROOF')
    proof = { started_at: Time.now.utc.iso8601, phase: 'check-outer-sandbox', state: 'running',
      fixture: root, inside_before: mac_release_inside_sandbox? }
    keep = lambda do
      File.write(proof_file + '.next', JSON.pretty_generate(proof))
      File.rename(proof_file + '.next', proof_file)
    end
    phase = lambda do |name|
      proof[:phase] = name
      proof[:observed_at] = Time.now.utc.iso8601
      keep.call
    end
    # Stream both pipes to separate durable files while Xcode runs. The previous
    # capture2e kept all output in memory until exit, so the native deadline lost
    # the failing command's output. This does not signal or supervise processes:
    # the existing native-heavy-work owner still owns that boundary.
    xcode = lambda do |name, command|
      prefix = proof_file.sub(/\\.json$/, '') + '-' + name.to_s
      entry = { command: command, started_at: Time.now.utc.iso8601, state: 'running',
        stdout_path: prefix + '.stdout.log', stderr_path: prefix + '.stderr.log',
        stdout_bytes: 0, stderr_bytes: 0, elapsed_seconds: 0 }
      proof[name] = entry
      phase.call(name.to_s)
      began = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      File.open(entry[:stdout_path], 'wb') do |stdout_file|
        File.open(entry[:stderr_path], 'wb') do |stderr_file|
          Open3.popen3(command) do |stdin, stdout, stderr, waiter|
            stdin.close
            entry[:pid] = waiter.pid
            keep.call
            streams = { stdout => [stdout_file, :stdout_bytes], stderr => [stderr_file, :stderr_bytes] }
            until streams.empty?
              IO.select(streams.keys).first.each do |stream|
                begin
                  chunk = stream.read_nonblock(16_384)
                  destination, count = streams.fetch(stream)
                  destination.write(chunk)
                  destination.flush
                  entry[count] += chunk.bytesize
                  entry[:elapsed_seconds] = Process.clock_gettime(Process::CLOCK_MONOTONIC) - began
                  keep.call
                rescue IO::WaitReadable
                  next
                rescue EOFError
                  streams.delete(stream)
                end
              end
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
      keep.call
      entry
    end
    command_output = lambda { |entry| File.read(entry[:stdout_path]) + File.read(entry[:stderr_path]) }
    begin
    keep.call
    raise 'The native gate must run inside its enforced host sandbox' unless proof[:inside_before]
    preference = ['defaults', 'read', 'com.apple.dt.Xcode', 'IDEPackageSupportDisableManifestSandbox']
    phase.call('read-preference-before')
    before_output, before_status = Open3.capture2e(*preference)
    phase.call('generate-project')
    run_xcodegen('generate', '--spec', File.join(root, 'project.json'), '--project-root', root, '--project', root)
    project = FastlaneCore::Project.new(project: File.join(root, 'ContainedManifestFixture.xcodeproj'),
      scheme: 'ContainedManifestFixture', configuration: 'Debug', derived_data_path: File.join(root, 'DerivedData'))
    proof[:arguments_before] = project.xcodebuild_parameters
    command = project.build_xcodebuild_resolvepackagedependencies_command
    negative = xcode.call(:negative, command)
    raise 'The baseline did not reproduce the nested manifest refusal' if negative[:exit] == 0 || !command_output.call(negative).include?('sandbox_apply: Operation not permitted')
    with_mac_release_manifest_support do
      command = project.build_xcodebuild_resolvepackagedependencies_command
      positive = xcode.call(:positive, command)
      raise command_output.call(positive) unless positive[:exit] == 0
      command = project.build_xcodebuild_showbuildsettings_command
      settings = xcode.call(:settings, command)
      raise command_output.call(settings) unless settings[:exit] == 0
      phase.call('configure-gym-fixture')
      # Gym.config= runs DetectValues and expects the real Configuration API,
      # not a Hash. The fixture supplies its known project and output values;
      # the empty installer identity avoids unrelated keychain discovery here.
      # The resolver and settings assertions above still execute real Xcode.
      Gym.config = FastlaneCore::Configuration.create(Gym::Options.available_options, {
        project: File.join(root, 'ContainedManifestFixture.xcodeproj'),
        scheme: 'ContainedManifestFixture', configuration: 'Debug',
        derived_data_path: File.join(root, 'DerivedData'), skip_archive: true,
        destination: 'generic/platform=macOS', skip_profile_detection: true,
        output_name: 'ContainedManifestFixture', build_path: File.join(root, 'Archives'),
        installer_cert_name: ''
      })
      Gym.project = project
      phase.call('check-archive-arguments')
      proof[:archive_arguments] = Gym::BuildCommandGenerator.options
      proof[:inside_during] = mac_release_inside_sandbox?
    end
    phase.call('check-scope-restoration')
    proof[:arguments_after] = project.xcodebuild_parameters
    begin
      with_mac_release_manifest_support { raise 'intentional fixture failure' }
    rescue RuntimeError => error
      raise unless error.message == 'intentional fixture failure'
    end
    proof[:arguments_after_failure] = project.xcodebuild_parameters
    proof[:inside_after] = mac_release_inside_sandbox?
    phase.call('read-preference-after')
    after_output, after_status = Open3.capture2e(*preference)
    proof[:global_preference_unchanged] = if before_status.success? && after_status.success?
      before_output == after_output
    else
      before_status.exitstatus == after_status.exitstatus && before_output.include?('does not exist') && after_output.include?('does not exist')
    end
    proof[:manifest] = JSON.parse(File.read(File.join(root, 'FixtureDependency', 'sandbox-proof.json')))
    proof[:state] = 'completed'
    phase.call('completed')
    rescue Exception => error
      proof[:state] = 'failed'
      proof[:failure] = { class: error.class.name, message: error.message }
      raise
    ensure
      proof[:observed_at] = Time.now.utc.iso8601
      keep.call
    end
  end
end
`);
  // Reuse the release owner's existing committed admission loader. This test
  // resolves a local package and reads settings; it never archives or signs.
  const owner = { state: 'running', started_at: new Date().toISOString(), fixture: folder, proof_path: proofPath,
    worker_seconds: workerSeconds, admission_seconds: admissionSeconds, caller_timeout_ms: callerTimeoutMs };
  keepJson(ownerPath, owner);
  const started = performance.now();
  const result = spawnSync('/usr/bin/python3', ['-I', '-S', '-B', join(homedir(), places.admission),
    '--timeout-seconds', String(workerSeconds), '--admission-timeout-seconds', String(admissionSeconds), '--',
    'fastlane', 'mac', 'prove_contained_manifest'], {
    cwd: folder, env: { ...process.env, TRILLION_TEST_SOURCE_FASTFILE: fastfile,
      TRILLION_MANIFEST_FIXTURE_ROOT: folder, TRILLION_MANIFEST_PROOF: proofPath, FASTLANE_SKIP_UPDATE_CHECK: '1' },
    encoding: 'utf8', timeout: callerTimeoutMs, maxBuffer: 2 * 1024 * 1024,
  });
  Object.assign(owner, { state: 'returned', finished_at: new Date().toISOString(), elapsed_seconds: (performance.now() - started) / 1000,
    exit: result.status, signal: result.signal, error: result.error ? { code: result.error.code, message: result.error.message } : null,
    stdout: result.stdout, stderr: result.stderr });
  keepJson(ownerPath, owner);
  // Kept separately from Ruby's progress: an uncertain surviving child may
  // still be writing that file. Never overwrite its phase with a guessed one.
  t.diagnostic('Native owner receipt: ' + ownerPath + '; Xcode progress: ' + proofPath);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const proof = JSON.parse(readFileSync(proofPath, 'utf8'));
  const outputOf = entry => readFileSync(entry.stdout_path, 'utf8') + readFileSync(entry.stderr_path, 'utf8');
  assert.equal(proof.state, 'completed');
  assert.notEqual(proof.negative.exit, 0);
  assert.match(outputOf(proof.negative), /sandbox_apply: Operation not permitted/);
  assert.equal(proof.positive.exit, 0, outputOf(proof.positive));
  assert.equal(proof.settings.exit, 0, outputOf(proof.settings));
  for (const command of [proof.positive.command, proof.settings.command, proof.archive_arguments.join(' ')]) {
    assert.equal(command.split(flag).length - 1, 1, command);
    assert.doesNotMatch(command, /DisablePluginExecutionSandbox|OTHER_SWIFT_FLAGS.*disable-sandbox|ENABLE_USER_SCRIPT_SANDBOXING/);
  }
  assert.deepEqual(proof.arguments_after, proof.arguments_before);
  assert.deepEqual(proof.arguments_after_failure, proof.arguments_before);
  assert.equal(proof.arguments_before.includes(flag), false);
  assert.equal(proof.inside_before, true);
  assert.equal(proof.inside_during, true);
  assert.equal(proof.inside_after, true);
  assert.equal(proof.manifest.sandboxed, true);
  assert.equal(proof.global_preference_unchanged, true);
  owner.validation = { ok: true, checked_at: new Date().toISOString() };
  keepJson(ownerPath, owner);
  cleanupConfirmed = /worker_exit=0 process_group_stopped=true/.test(result.stderr || '');
});
