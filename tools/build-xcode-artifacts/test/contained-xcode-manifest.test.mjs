import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fastfile = fileURLToPath(new URL('../fastlane/fastlane/Fastfile', import.meta.url));
const places = JSON.parse(readFileSync(new URL('../build/mac-release-places.json', import.meta.url), 'utf8'));
const flag = '-IDEPackageSupportDisableManifestSandbox=YES';

test('the admitted real Xcode resolver keeps its outer sandbox and scopes only the manifest option',
  { skip: process.platform !== 'darwin', timeout: 1_100_000 }, t => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'contained manifest fixture ')));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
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
require 'gym'
import ENV.fetch('TRILLION_TEST_SOURCE_FASTFILE')

platform :mac do
  lane :prove_contained_manifest do
    root = ENV.fetch('TRILLION_MANIFEST_FIXTURE_ROOT')
    proof = { inside_before: mac_release_inside_sandbox? }
    unless proof[:inside_before]
      diagnostic = {}
      begin
        require 'fiddle'
        library = Fiddle.dlopen('/usr/lib/system/libsystem_sandbox.dylib')
        check = Fiddle::Function.new(library['sandbox_check'], [Fiddle::TYPE_INT, Fiddle::TYPE_VOIDP, Fiddle::TYPE_INT], Fiddle::TYPE_INT)
        diagnostic[:ruby_result] = check.call(Process.pid, 0, 0)
      rescue LoadError, StandardError => error
        diagnostic[:ruby_error] = { class: error.class.name, message: error.message }
      end
      diagnostic[:system_python] = Open3.capture2e('/usr/bin/python3', '-I', '-B', '-c',
        'import ctypes, os; check = ctypes.CDLL("/usr/lib/system/libsystem_sandbox.dylib").sandbox_check; check.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_int]; check.restype = ctypes.c_int; print(check(os.getpid(), None, 0))').first
      raise 'The actual sandbox query must succeed before the regression: ' + JSON.generate(diagnostic)
    end
    preference = ['defaults', 'read', 'com.apple.dt.Xcode', 'IDEPackageSupportDisableManifestSandbox']
    before_output, before_status = Open3.capture2e(*preference)
    run_xcodegen('generate', '--spec', File.join(root, 'project.json'), '--project-root', root, '--project', root)
    project = FastlaneCore::Project.new(project: File.join(root, 'ContainedManifestFixture.xcodeproj'),
      scheme: 'ContainedManifestFixture', configuration: 'Debug', derived_data_path: File.join(root, 'DerivedData'))
    proof[:arguments_before] = project.xcodebuild_parameters
    command = project.build_xcodebuild_resolvepackagedependencies_command
    output, status = Open3.capture2e(command)
    proof[:negative] = { command: command, exit: status.exitstatus, output: output }
    raise 'The baseline did not reproduce the nested manifest refusal' if status.success? || !output.include?('sandbox_apply: Operation not permitted')
    with_mac_release_manifest_support do
      command = project.build_xcodebuild_resolvepackagedependencies_command
      output, status = Open3.capture2e(command)
      proof[:positive] = { command: command, exit: status.exitstatus, output: output }
      raise output unless status.success?
      command = project.build_xcodebuild_showbuildsettings_command
      output, status = Open3.capture2e(command)
      proof[:settings] = { command: command, exit: status.exitstatus, output: output }
      raise output unless status.success?
      Gym.project = project
      Gym.config = { skip_archive: true }
      proof[:archive_arguments] = Gym::BuildCommandGenerator.options
      proof[:inside_during] = mac_release_inside_sandbox?
    end
    proof[:arguments_after] = project.xcodebuild_parameters
    begin
      with_mac_release_manifest_support { raise 'intentional fixture failure' }
    rescue RuntimeError => error
      raise unless error.message == 'intentional fixture failure'
    end
    proof[:arguments_after_failure] = project.xcodebuild_parameters
    proof[:inside_after] = mac_release_inside_sandbox?
    after_output, after_status = Open3.capture2e(*preference)
    proof[:global_preference_unchanged] = if before_status.success? && after_status.success?
      before_output == after_output
    else
      before_status.exitstatus == after_status.exitstatus && before_output.include?('does not exist') && after_output.include?('does not exist')
    end
    proof[:manifest] = JSON.parse(File.read(File.join(root, 'FixtureDependency', 'sandbox-proof.json')))
    File.write(File.join(root, 'proof.json'), JSON.pretty_generate(proof))
  end
end
`);
  // Reuse the release owner's existing committed admission loader. This test
  // resolves a local package and reads settings; it never archives or signs.
  const result = spawnSync('/usr/bin/python3', ['-I', '-S', '-B', join(homedir(), places.admission),
    '--timeout-seconds', '180', '--admission-timeout-seconds', '900', '--',
    'fastlane', 'mac', 'prove_contained_manifest'], {
    cwd: folder, env: { ...process.env, TRILLION_TEST_SOURCE_FASTFILE: fastfile,
      TRILLION_MANIFEST_FIXTURE_ROOT: folder, FASTLANE_SKIP_UPDATE_CHECK: '1' },
    encoding: 'utf8', timeout: 1_090_000, maxBuffer: 2 * 1024 * 1024,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const proof = JSON.parse(readFileSync(join(folder, 'proof.json'), 'utf8'));
  assert.notEqual(proof.negative.exit, 0);
  assert.match(proof.negative.output, /sandbox_apply: Operation not permitted/);
  assert.equal(proof.positive.exit, 0, proof.positive.output);
  assert.equal(proof.settings.exit, 0, proof.settings.output);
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
  if (process.env.TRILLION_CONTAINED_MANIFEST_PROOF) {
    writeFileSync(process.env.TRILLION_CONTAINED_MANIFEST_PROOF, JSON.stringify(proof, null, 2) + '\n');
  }
});
