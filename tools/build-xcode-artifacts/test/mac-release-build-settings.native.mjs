import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fastfile = fileURLToPath(new URL('../fastlane/fastlane/Fastfile', import.meta.url));
const policy = JSON.parse(readFileSync(new URL('../fastlane/fastlane/mac-release-build-settings.json', import.meta.url), 'utf8'));
const retained = JSON.parse(readFileSync(new URL('../checks/retained-mac-settings-input.json', import.meta.url), 'utf8'));
const places = JSON.parse(readFileSync(new URL('../build/mac-release-places.json', import.meta.url), 'utf8'));
const admissionSeconds = 900;
const workerSeconds = 900;
const callerTimeoutMs = (admissionSeconds + workerSeconds + 30) * 1000;
const keepJson = (path, value) => {
  writeFileSync(path + '.next', JSON.stringify(value, null, 2) + '\n');
  renameSync(path + '.next', path);
};
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function verifyRetainedInputs(app) {
  assert.equal(realpathSync(app), app, 'The retained original app is its physical folder');
  const head = spawnSync('/usr/bin/git', ['-C', app, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(head.error, undefined);
  assert.equal(head.status, 0, head.stderr);
  assert.equal(head.stdout.trim(), retained.app_commit);
  const changed = spawnSync('/usr/bin/git', ['-C', app, 'diff', '--quiet', 'HEAD', '--'], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(changed.error, undefined);
  assert.equal(changed.status, 0, 'The retained tracked app source must remain unchanged');
  return retained.files.map(file => {
    const path = join(app, file.path);
    assert.equal(realpathSync(path), path);
    const bytes = readFileSync(path);
    assert.equal(bytes.length, file.bytes, file.path);
    assert.equal(sha256(bytes), file.sha256, file.path);
    return { ...file };
  });
}

test('the real Fastlane timeout consumer reads settings from the retained failed app within the scoped release budget',
  { skip: process.platform !== 'darwin', timeout: callerTimeoutMs + 30_000 }, t => {
  // The existing failed run is the real 3/6/12/24-second Xcode negative proof.
  // Do not repeat that expensive failure or regenerate its project. This gate
  // reads those exact retained inputs once through Fastlane's actual consumer.
  const app = join(homedir(), retained.app_home_relative);
  const before = verifyRetainedInputs(app);
  assert.ok(Number.isInteger(policy.timeout_seconds) && policy.timeout_seconds > 171.022);
  assert.ok(policy.timeout_seconds < workerSeconds);
  assert.equal(policy.retries, 0);
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'mac settings budget proof ')));
  let cleanupConfirmed = false;
  t.after(() => { if (cleanupConfirmed) rmSync(folder, { recursive: true, force: true }); });
  mkdirSync(join(folder, 'fastlane'));
  const proofPath = process.env.TRILLION_MAC_SETTINGS_PROOF || join(folder, 'proof.json');
  const ownerPath = proofPath.replace(/\.json$/, '') + '.owner.json';
  writeFileSync(join(folder, 'fastlane', 'Fastfile'), `
require 'json'
require 'time'
require 'rbconfig'
require 'digest'
require 'fastlane_core/project'
import ENV.fetch('TRILLION_SETTINGS_SOURCE_FASTFILE')

platform :mac do
  lane :prove_release_settings_budget do
    proof_file = ENV.fetch('TRILLION_SETTINGS_PROOF')
    keys = ['FASTLANE_XCODEBUILD_SETTINGS_TIMEOUT', 'FASTLANE_XCODEBUILD_SETTINGS_RETRIES']
    original = keys.to_h { |key| [key, ENV[key]] }
    proof = { state: 'running', phase: 'scope-and-consumer', started_at: Time.now.utc.iso8601,
      app: ENV.fetch('TRILLION_SETTINGS_APP'), policy: JSON.parse(ENV.fetch('TRILLION_SETTINGS_POLICY')) }
    keep = lambda do
      proof[:observed_at] = Time.now.utc.iso8601
      File.write(proof_file + '.next', JSON.pretty_generate(proof))
      File.rename(proof_file + '.next', proof_file)
    end
    begin
      keep.call
      raise 'The unchanged outer tool sandbox is required' unless mac_release_inside_sandbox?
      keys.each { |key| ENV.delete(key) }
      proof[:default_timeout] = FastlaneCore::Project.xcode_build_settings_timeout
      proof[:default_retries] = FastlaneCore::Project.xcode_build_settings_retries
      raise 'Unexpected actual Fastlane defaults' unless proof[:default_timeout] == 3 && proof[:default_retries] == 3
      # A fixed four-second Ruby child exercises the same real Timeout consumer
      # without starting another failing Xcode process. Its first three-second
      # attempt must time out; do not repeat it. The original Xcode failure is
      # retained separately with exact inputs and all four actual attempts.
      probe = [RbConfig.ruby, '-e', "sleep 4; print 'settings budget probe'"].shelljoin
      began = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      begin
        FastlaneCore::Project.run_command(probe,
          timeout: FastlaneCore::Project.xcode_build_settings_timeout, retries: 0, print: false)
        raise 'The original three-second deadline did not refuse the four-second probe'
      rescue Timeout::Error
        proof[:default_probe] = { timed_out: true, elapsed_seconds: Process.clock_gettime(Process::CLOCK_MONOTONIC) - began }
      end
      with_mac_release_build_settings_budget do
        proof[:inside_timeout] = FastlaneCore::Project.xcode_build_settings_timeout
        proof[:inside_retries] = FastlaneCore::Project.xcode_build_settings_retries
        began = Process.clock_gettime(Process::CLOCK_MONOTONIC)
        output = FastlaneCore::Project.run_command(probe,
          timeout: proof[:inside_timeout], retries: proof[:inside_retries], print: false)
        status = $?
        raise 'The corrected real consumer did not complete the same probe' unless status&.success? && output == 'settings budget probe'
        proof[:corrected_probe] = { exit: status.exitstatus, elapsed_seconds: Process.clock_gettime(Process::CLOCK_MONOTONIC) - began }
      end
      proof[:absence_restored] = keys.all? { |key| !ENV.key?(key) }
      raise 'The budget leaked a previously absent environment value' unless proof[:absence_restored]
      ENV[keys[0]], ENV[keys[1]] = '19', '2'
      begin
        with_mac_release_build_settings_budget { raise 'intentional settings scope failure' }
      rescue RuntimeError => error
        raise unless error.message == 'intentional settings scope failure'
      end
      proof[:prior_values_restored_after_failure] = ENV[keys[0]] == '19' && ENV[keys[1]] == '2'
      raise 'The budget did not restore the caller after failure' unless proof[:prior_values_restored_after_failure]
      keys.each { |key| ENV.delete(key) }
      project = FastlaneCore::Project.new(project: File.join(proof[:app], 'macos', 'TrillionMac.xcodeproj'),
        scheme: 'TrillionMac', configuration: 'Release')
      proof[:arguments_before] = project.xcodebuild_parameters
      with_mac_release_build_settings_budget do
        with_mac_release_manifest_support do
          command = project.build_xcodebuild_showbuildsettings_command
          proof[:phase] = 'actual-retained-app-settings'
          entry = { command: command, state: 'running', started_at: Time.now.utc.iso8601,
            timeout_seconds: FastlaneCore::Project.xcode_build_settings_timeout,
            retries: FastlaneCore::Project.xcode_build_settings_retries,
            output_path: proof_file.sub(/\\.json$/, '') + '.settings.log' }
          proof[:settings] = entry
          keep.call
          began = Process.clock_gettime(Process::CLOCK_MONOTONIC)
          begin
            output = FastlaneCore::Project.run_command(command,
              timeout: entry[:timeout_seconds], retries: entry[:retries], print: true)
            status = $?
            entry[:pid] = status&.pid
            entry[:exit] = status&.exitstatus
            entry[:signal] = status&.termsig
            File.binwrite(entry[:output_path], output)
            entry[:output_bytes] = output.bytesize
            entry[:output_sha256] = Digest::SHA256.hexdigest(output)
            raise 'Actual Xcode settings did not exit successfully' unless status&.success?
            raise 'Actual settings did not describe the retained app bundle' unless output.lines.any? { |line| line.strip == 'PRODUCT_BUNDLE_IDENTIFIER = ai.gettrillion.macos' }
            entry[:state] = 'ended'
          ensure
            entry[:elapsed_seconds] = Process.clock_gettime(Process::CLOCK_MONOTONIC) - began
            entry[:finished_at] = Time.now.utc.iso8601
            keep.call
          end
        end
      end
      proof[:arguments_after] = project.xcodebuild_parameters
      proof[:inside_after] = mac_release_inside_sandbox?
      proof[:scope_restored] = keys.all? { |key| !ENV.key?(key) }
      raise 'The corrected settings scope or outer sandbox changed' unless proof[:scope_restored] && proof[:inside_after] && proof[:arguments_after] == proof[:arguments_before]
      proof[:phase], proof[:state] = 'completed', 'completed'
    rescue Exception => error
      proof[:state] = 'failed'
      proof[:failure] = { class: error.class.name, message: error.message }
      raise
    ensure
      original.each { |key, value| value.nil? ? ENV.delete(key) : ENV[key] = value }
      proof[:original_environment_restored] = keys.all? { |key| ENV[key] == original[key] }
      keep.call
    end
  end
end
`);
  const owner = { state: 'running', started_at: new Date().toISOString(), fixture: folder,
    retained, before, proof_path: proofPath, worker_seconds: workerSeconds,
    admission_seconds: admissionSeconds, caller_timeout_ms: callerTimeoutMs };
  keepJson(ownerPath, owner);
  const began = performance.now();
  const result = spawnSync('/usr/bin/python3', ['-I', '-S', '-B', join(homedir(), places.admission),
    '--timeout-seconds', String(workerSeconds), '--admission-timeout-seconds', String(admissionSeconds), '--',
    'fastlane', 'mac', 'prove_release_settings_budget'], {
    cwd: folder, env: { ...process.env, FASTLANE_SKIP_UPDATE_CHECK: '1', TRILLION_SETTINGS_SOURCE_FASTFILE: fastfile,
      TRILLION_SETTINGS_APP: app, TRILLION_SETTINGS_PROOF: proofPath, TRILLION_SETTINGS_POLICY: JSON.stringify(policy) },
    encoding: 'utf8', timeout: callerTimeoutMs, maxBuffer: 2 * 1024 * 1024,
  });
  Object.assign(owner, { state: 'returned', finished_at: new Date().toISOString(),
    elapsed_seconds: (performance.now() - began) / 1000, exit: result.status, signal: result.signal,
    error: result.error ? { code: result.error.code, message: result.error.message } : null,
    stdout: result.stdout, stderr: result.stderr });
  keepJson(ownerPath, owner);
  t.diagnostic('Native owner receipt: ' + ownerPath + '; actual settings proof: ' + proofPath);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr || '', /worker_exit=0 process_group_stopped=true/);
  const proof = JSON.parse(readFileSync(proofPath, 'utf8'));
  assert.equal(proof.state, 'completed');
  assert.equal(proof.default_timeout, 3);
  assert.equal(proof.default_retries, 3);
  assert.equal(proof.default_probe.timed_out, true);
  assert.equal(proof.corrected_probe.exit, 0);
  assert.equal(proof.inside_timeout, policy.timeout_seconds);
  assert.equal(proof.inside_retries, policy.retries);
  assert.equal(proof.absence_restored, true);
  assert.equal(proof.prior_values_restored_after_failure, true);
  assert.equal(proof.scope_restored, true);
  assert.equal(proof.original_environment_restored, true);
  assert.equal(proof.settings.exit, 0);
  assert.equal(proof.settings.timeout_seconds, policy.timeout_seconds);
  assert.equal(proof.settings.retries, 0);
  assert.ok(proof.settings.elapsed_seconds < policy.timeout_seconds);
  const output = readFileSync(proof.settings.output_path);
  assert.equal(output.length, proof.settings.output_bytes);
  assert.equal(sha256(output), proof.settings.output_sha256);
  assert.match(output.toString('utf8'), /^\s*PRODUCT_BUNDLE_IDENTIFIER = ai\.gettrillion\.macos\s*$/m);
  const flag = '-IDEPackageSupportDisableManifestSandbox=YES';
  assert.equal(proof.settings.command.split(flag).length - 1, 1);
  assert.doesNotMatch(proof.settings.command, /DisablePluginExecutionSandbox|OTHER_SWIFT_FLAGS.*disable-sandbox|ENABLE_USER_SCRIPT_SANDBOXING/);
  assert.deepEqual(proof.arguments_after, proof.arguments_before);
  assert.equal(proof.inside_after, true);
  const after = verifyRetainedInputs(app);
  assert.deepEqual(after, before);
  owner.after = after;
  owner.validation = { ok: true, checked_at: new Date().toISOString() };
  keepJson(ownerPath, owner);
  cleanupConfirmed = true;
});
